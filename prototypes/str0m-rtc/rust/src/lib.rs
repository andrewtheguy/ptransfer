//! str0m as a WASI reactor for Bun.
//!
//! str0m is sans-IO: it owns ICE, DTLS, SCTP and the data channels, and
//! nothing else. The host (rtc.ts) owns the UDP sockets and the timer, feeds
//! datagrams and timeouts in, and drains `peer_poll` after each. The clock is
//! WASI's monotonic clock, which is why this targets wasm32-wasip1: on
//! wasm32-unknown-unknown `Instant::now()` panics.
//!
//! The ABI is plain integers. Byte strings in go through `in_buf`, which the
//! host fills before a call; byte strings out are left in the out buffer,
//! read through `out_ptr`/`out_len` before the next call. Socket addresses
//! are interned on both sides as small integers (`addr_intern`), so a
//! datagram crosses the boundary without any text.

use std::cell::RefCell;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::time::Instant;

use str0m::change::{SdpAnswer, SdpOffer, SdpPendingOffer};
use str0m::channel::{ChannelConfig, ChannelId};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};

struct Peer {
    rtc: Rtc,
    pending: Option<SdpPendingOffer>,
    /// Labels of channels to be negotiated in the next offer.
    queued: Vec<(u32, String)>,
    /// Whether an offer made or accepted has negotiated SCTP. From then on a
    /// new channel needs no offer: str0m opens it once SCTP is up.
    has_sctp: bool,
    /// Host channel handle → str0m's id, once it has one.
    channels: HashMap<u32, ChannelId>,
    next_handle: u32,
}

impl Peer {
    fn handle_of(&self, id: ChannelId) -> Option<u32> {
        self.channels
            .iter()
            .find_map(|(h, c)| (*c == id).then_some(*h))
    }
}

#[derive(Default)]
struct State {
    peers: Vec<Option<Peer>>,
    input: Vec<u8>,
    out: Vec<u8>,
    out_a: u32,
    out_b: u32,
    delay_ms: f64,
    addrs: Vec<SocketAddr>,
    addr_ids: HashMap<SocketAddr, u32>,
}

thread_local! {
    static S: RefCell<State> = RefCell::new(State::default());
}

fn with<R>(f: impl FnOnce(&mut State) -> R) -> R {
    S.with(|s| f(&mut s.borrow_mut()))
}

fn input_str(s: &State, len: u32) -> Result<&str, i32> {
    std::str::from_utf8(&s.input[..len as usize]).map_err(|_| -2)
}

fn set_err(s: &mut State, e: impl std::fmt::Display) -> i32 {
    s.out.clear();
    s.out.extend_from_slice(e.to_string().as_bytes());
    -1
}

fn set_out(s: &mut State, bytes: &[u8]) {
    s.out.clear();
    s.out.extend_from_slice(bytes);
}

fn intern(s: &mut State, a: SocketAddr) -> u32 {
    if let Some(id) = s.addr_ids.get(&a) {
        return *id;
    }
    let id = s.addrs.len() as u32;
    s.addrs.push(a);
    s.addr_ids.insert(a, id);
    id
}

macro_rules! peer {
    ($s:expr, $p:expr) => {
        match $s.peers.get_mut($p as usize).and_then(|p| p.as_mut()) {
            Some(peer) => peer,
            None => return -3,
        }
    };
}

// ---------------------------------------------------------------- buffers

/// A buffer of `len` bytes for the host to write the next call's input into.
#[no_mangle]
pub extern "C" fn in_buf(len: u32) -> *mut u8 {
    with(|s| {
        if s.input.len() < len as usize {
            s.input.resize(len as usize, 0);
        }
        s.input.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn out_ptr() -> *const u8 {
    with(|s| s.out.as_ptr())
}

#[no_mangle]
pub extern "C" fn out_len() -> u32 {
    with(|s| s.out.len() as u32)
}

#[no_mangle]
pub extern "C" fn out_a() -> u32 {
    with(|s| s.out_a)
}

#[no_mangle]
pub extern "C" fn out_b() -> u32 {
    with(|s| s.out_b)
}

#[no_mangle]
pub extern "C" fn out_delay_ms() -> f64 {
    with(|s| s.delay_ms)
}

/// Intern the socket address written to the input as text ("ip:port").
#[no_mangle]
pub extern "C" fn addr_intern(len: u32) -> i32 {
    with(|s| {
        let a: SocketAddr = match input_str(s, len).map(|t| t.parse()) {
            Ok(Ok(a)) => a,
            Ok(Err(e)) => return set_err(s, e),
            Err(c) => return c,
        };
        intern(s, a) as i32
    })
}

/// The text of an interned address, in the out buffer.
#[no_mangle]
pub extern "C" fn addr_text(id: u32) -> i32 {
    with(|s| match s.addrs.get(id as usize).copied() {
        Some(a) => {
            set_out(s, a.to_string().as_bytes());
            0
        }
        None => -3,
    })
}

// ---------------------------------------------------------------- peers

#[no_mangle]
pub extern "C" fn peer_new() -> i32 {
    with(|s| {
        let rtc = Rtc::builder().build(Instant::now());
        let peer = Peer {
            rtc,
            pending: None,
            queued: Vec::new(),
            has_sctp: false,
            channels: HashMap::new(),
            next_handle: 0,
        };
        if let Some(i) = s.peers.iter().position(|p| p.is_none()) {
            s.peers[i] = Some(peer);
            i as i32
        } else {
            s.peers.push(Some(peer));
            (s.peers.len() - 1) as i32
        }
    })
}

#[no_mangle]
pub extern "C" fn peer_free(p: u32) {
    with(|s| {
        if let Some(slot) = s.peers.get_mut(p as usize) {
            *slot = None;
        }
    })
}

#[no_mangle]
pub extern "C" fn peer_close(p: u32) -> i32 {
    with(|s| {
        peer!(s, p).rtc.disconnect();
        0
    })
}

/// Add a local candidate. kind 0 = host at `addr`; kind 1 = server
/// reflexive at `addr` whose base is `base`. Writes its SDP text out.
#[no_mangle]
pub extern "C" fn peer_add_local_candidate(p: u32, kind: u32, addr: u32, base: u32) -> i32 {
    with(|s| {
        let (Some(a), Some(b)) = (
            s.addrs.get(addr as usize).copied(),
            s.addrs.get(base as usize).copied(),
        ) else {
            return -3;
        };
        let c = match kind {
            0 => Candidate::host(a, "udp"),
            _ => Candidate::server_reflexive(a, b, "udp"),
        };
        let c = match c {
            Ok(c) => c,
            Err(e) => return set_err(s, e),
        };
        let added = peer!(s, p)
            .rtc
            .add_local_candidate(c)
            .map(|c| c.to_sdp_string());
        match added {
            Some(text) => {
                set_out(s, text.as_bytes());
                0
            }
            // A duplicate, or redundant with one already there.
            None => 1,
        }
    })
}

#[no_mangle]
pub extern "C" fn peer_add_remote_candidate(p: u32, len: u32) -> i32 {
    with(|s| {
        let text = match input_str(s, len) {
            Ok(t) => t.trim().trim_start_matches("a=").to_string(),
            Err(c) => return c,
        };
        match Candidate::from_sdp_string(&text) {
            Ok(c) => {
                peer!(s, p).rtc.add_remote_candidate(c);
                0
            }
            Err(e) => set_err(s, e),
        }
    })
}

/// Create a data channel; returns its handle. Before the connection is up it
/// is negotiated in the next offer; after, it opens in-band (DCEP).
#[no_mangle]
pub extern "C" fn peer_create_channel(p: u32, len: u32) -> i32 {
    with(|s| {
        let label = match input_str(s, len) {
            Ok(t) => t.to_string(),
            Err(c) => return c,
        };
        let peer = peer!(s, p);
        let h = peer.next_handle;
        peer.next_handle += 1;
        if peer.has_sctp {
            let id = peer.rtc.direct_api().create_data_channel(ChannelConfig {
                label,
                ..Default::default()
            });
            peer.channels.insert(h, id);
        } else {
            peer.queued.push((h, label));
        }
        h as i32
    })
}

/// Make an offer carrying the queued channels; its SDP is written out.
#[no_mangle]
pub extern "C" fn peer_create_offer(p: u32) -> i32 {
    with(|s| {
        let peer = peer!(s, p);
        let mut api = peer.rtc.sdp_api();
        let mut ids = Vec::new();
        for (h, label) in peer.queued.drain(..) {
            ids.push((h, api.add_channel(label)));
        }
        let Some((offer, pending)) = api.apply() else {
            return set_err(s, "nothing to offer");
        };
        peer.channels.extend(ids);
        peer.pending = Some(pending);
        let sdp = offer.to_sdp_string();
        peer.has_sctp |= sdp.contains("m=application");
        set_out(s, sdp.as_bytes());
        0
    })
}

/// Accept a remote offer; the answer's SDP is written out.
#[no_mangle]
pub extern "C" fn peer_accept_offer(p: u32, len: u32) -> i32 {
    with(|s| {
        let offer = match input_str(s, len).map(SdpOffer::from_sdp_string) {
            Ok(Ok(o)) => o,
            Ok(Err(e)) => return set_err(s, e),
            Err(c) => return c,
        };
        let has_sctp = offer.to_sdp_string().contains("m=application");
        let peer = peer!(s, p);
        let answer = match peer.rtc.sdp_api().accept_offer(offer) {
            Ok(a) => a,
            Err(e) => return set_err(s, e),
        };
        peer.has_sctp |= has_sctp;
        if peer.has_sctp {
            // Channels made before the offer came: an answerer makes no offer
            // to carry them, so open them the way a later one is.
            for (h, label) in std::mem::take(&mut peer.queued) {
                let id = peer.rtc.direct_api().create_data_channel(ChannelConfig {
                    label,
                    ..Default::default()
                });
                peer.channels.insert(h, id);
            }
        }
        set_out(s, answer.to_sdp_string().as_bytes());
        0
    })
}

#[no_mangle]
pub extern "C" fn peer_accept_answer(p: u32, len: u32) -> i32 {
    with(|s| {
        let answer = match input_str(s, len).map(SdpAnswer::from_sdp_string) {
            Ok(Ok(a)) => a,
            Ok(Err(e)) => return set_err(s, e),
            Err(c) => return c,
        };
        let peer = peer!(s, p);
        let Some(pending) = peer.pending.take() else {
            return set_err(s, "no offer pending");
        };
        match peer.rtc.sdp_api().accept_answer(pending, answer) {
            Ok(()) => 0,
            Err(e) => set_err(s, e),
        }
    })
}

/// A datagram of `len` input bytes from interned `src` to interned `dst`.
/// Returns 0 if taken, 1 if not for this peer, negative on error.
#[no_mangle]
pub extern "C" fn peer_receive(p: u32, src: u32, dst: u32, len: u32) -> i32 {
    with(|s| {
        let (Some(source), Some(destination)) = (
            s.addrs.get(src as usize).copied(),
            s.addrs.get(dst as usize).copied(),
        ) else {
            return -3;
        };
        let State {
            peers, input, out, ..
        } = s;
        let Some(peer) = peers.get_mut(p as usize).and_then(|p| p.as_mut()) else {
            return -3;
        };
        let recv = match Receive::new(Protocol::Udp, source, destination, &input[..len as usize]) {
            Ok(r) => r,
            Err(_) => return 1,
        };
        let input = Input::Receive(Instant::now(), recv);
        if !peer.rtc.accepts(&input) {
            return 1;
        }
        match peer.rtc.handle_input(input) {
            Ok(()) => 0,
            Err(e) => {
                out.clear();
                out.extend_from_slice(e.to_string().as_bytes());
                -1
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn peer_tick(p: u32) -> i32 {
    with(
        |s| match peer!(s, p).rtc.handle_input(Input::Timeout(Instant::now())) {
            Ok(()) => 0,
            Err(e) => set_err(s, e),
        },
    )
}

const K_TIMEOUT: i32 = 1;
const K_TRANSMIT: i32 = 2;
const K_ICE: i32 = 3;
const K_CONNECTED: i32 = 4;
const K_OPEN: i32 = 5;
const K_DATA: i32 = 6;
const K_CLOSE: i32 = 7;
const K_LOW: i32 = 8;
const K_DEAD: i32 = 9;

/// The next output. See the K_* kinds: out_a/out_b/out buffer/out_delay_ms
/// carry its fields. Call until it returns K_TIMEOUT (or K_DEAD).
#[no_mangle]
pub extern "C" fn peer_poll(p: u32) -> i32 {
    with(|s| loop {
        let peer = peer!(s, p);
        if !peer.rtc.is_alive() {
            return K_DEAD;
        }
        let output = match peer.rtc.poll_output() {
            Ok(o) => o,
            Err(e) => return set_err(s, e),
        };
        match output {
            Output::Timeout(t) => {
                s.delay_ms = t
                    .checked_duration_since(Instant::now())
                    .map(|d| d.as_secs_f64() * 1000.0)
                    .unwrap_or(0.0);
                return K_TIMEOUT;
            }
            Output::Transmit(t) => {
                set_out(s, &t.contents);
                s.out_a = intern(s, t.source);
                s.out_b = intern(s, t.destination);
                return K_TRANSMIT;
            }
            Output::Event(e) => match e {
                Event::Connected => return K_CONNECTED,
                Event::IceConnectionStateChange(st) => {
                    s.out_a = match st {
                        IceConnectionState::New => 0,
                        IceConnectionState::Checking => 1,
                        IceConnectionState::Connected => 2,
                        IceConnectionState::Completed => 3,
                        IceConnectionState::Disconnected => 4,
                    };
                    return K_ICE;
                }
                Event::ChannelOpen(id, label) => {
                    let (h, remote) = match peer.handle_of(id) {
                        Some(h) => (h, 0),
                        None => {
                            let h = peer.next_handle;
                            peer.next_handle += 1;
                            peer.channels.insert(h, id);
                            (h, 1)
                        }
                    };
                    s.out_a = h;
                    s.out_b = remote;
                    set_out(s, label.as_bytes());
                    return K_OPEN;
                }
                Event::ChannelData(d) => {
                    let Some(h) = peer.handle_of(d.id) else {
                        continue;
                    };
                    s.out_a = h;
                    s.out_b = d.binary as u32;
                    // Swap rather than copy: the data is already a Vec.
                    s.out = d.data;
                    return K_DATA;
                }
                Event::ChannelClose(id) => {
                    let Some(h) = peer.handle_of(id) else {
                        continue;
                    };
                    peer.channels.remove(&h);
                    s.out_a = h;
                    return K_CLOSE;
                }
                Event::ChannelBufferedAmountLow(id) => {
                    let Some(h) = peer.handle_of(id) else {
                        continue;
                    };
                    s.out_a = h;
                    return K_LOW;
                }
                _ => continue,
            },
        }
    })
}

fn channel_id(peer: &Peer, h: u32) -> Option<ChannelId> {
    peer.channels.get(&h).copied()
}

/// Send `len` input bytes. 1 accepted, 0 no room (try after a buffered-low
/// event), negative on error.
#[no_mangle]
pub extern "C" fn channel_send(p: u32, h: u32, binary: u32, len: u32) -> i32 {
    with(|s| {
        let State {
            peers, input, out, ..
        } = s;
        let Some(peer) = peers.get_mut(p as usize).and_then(|p| p.as_mut()) else {
            return -3;
        };
        let Some(id) = channel_id(peer, h) else {
            return -3;
        };
        let Some(mut ch) = peer.rtc.channel(id) else {
            return -3;
        };
        match ch.write(binary != 0, &input[..len as usize]) {
            Ok(true) => 1,
            Ok(false) => 0,
            Err(e) => {
                out.clear();
                out.extend_from_slice(e.to_string().as_bytes());
                -1
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn channel_buffered(p: u32, h: u32) -> f64 {
    with(|s| {
        let Some(peer) = s.peers.get_mut(p as usize).and_then(|p| p.as_mut()) else {
            return 0.0;
        };
        let Some(id) = channel_id(peer, h) else {
            return 0.0;
        };
        peer.rtc
            .channel(id)
            .map(|mut c| c.buffered_amount() as f64)
            .unwrap_or(0.0)
    })
}

#[no_mangle]
pub extern "C" fn channel_set_low(p: u32, h: u32, threshold: f64) -> i32 {
    with(|s| {
        let peer = peer!(s, p);
        let Some(id) = channel_id(peer, h) else {
            return -3;
        };
        if let Some(mut c) = peer.rtc.channel(id) {
            c.set_buffered_amount_low_threshold(threshold as usize);
        }
        0
    })
}

#[no_mangle]
pub extern "C" fn channel_close(p: u32, h: u32) -> i32 {
    with(|s| {
        let peer = peer!(s, p);
        let Some(id) = channel_id(peer, h) else {
            return -3;
        };
        peer.rtc.direct_api().close_data_channel(id);
        0
    })
}
