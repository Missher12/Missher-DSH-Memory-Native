//! Stdio is normally read directly. A long first import is special:
//! park only the operations that actually need the published database.
//! Their original frames retain both the request id and the IPC deadline.
use super::*;
use std::{collections::VecDeque, sync::mpsc, time::Duration};

const LIMIT: usize = 64 * 1024 * 1024;

fn receive() -> Result<Option<Vec<u8>>> {
    let mut reader = io::stdin().lock();
    let mut prefix = [0; 4];
    if reader.read(&mut prefix[..1])? == 0 {
        return Ok(None);
    }
    reader.read_exact(&mut prefix[1..])?;
    let n = u32::from_be_bytes(prefix) as usize;
    ensure!(n <= LIMIT, "frame limit");
    let mut packet = vec![0; n];
    reader.read_exact(&mut packet)?;
    Ok(Some(packet))
}

#[derive(Default)]
pub(super) struct Inbox {
    deferred: VecDeque<Vec<u8>>,
    used: usize,
    input: Option<mpsc::Receiver<Result<Option<Vec<u8>>>>>,
}

impl Inbox {
    pub(super) fn defer(&mut self, packet: Vec<u8>) -> Result<()> {
        let used = self
            .used
            .saturating_add(packet.len() + std::mem::size_of::<Vec<u8>>());
        ensure!(used <= LIMIT, "memory engine busy");
        if self.input.is_none() {
            let (tx, rx) = mpsc::sync_channel(0);
            // Once a command is waiting, the import may finish while the
            // client is waiting for that very answer. Never depend on the
            // arrival of a second frame to wake the database thread.
            std::thread::Builder::new()
                .name("frames".into())
                .spawn(move || {
                    loop {
                        let next = receive();
                        let end = !matches!(next, Ok(Some(_)));
                        if tx.send(next).is_err() || end {
                            break;
                        }
                    }
                })?;
            self.input = Some(rx);
        }
        self.deferred.push_back(packet);
        self.used = used;
        Ok(())
    }

    // A closed caller cannot confirm a deferred mutation. Accepted turn/end
    // receipts are handled separately by Runtime::finish.
    pub(super) fn next(&mut self, runtime: Option<&Runtime>) -> Result<Option<(Vec<u8>, bool)>> {
        let importing = || runtime.is_some_and(Runtime::importing);
        let Some(rx) = &self.input else {
            return Ok(receive()?.map(|p| (p, importing())));
        };
        loop {
            if self.deferred.is_empty() {
                return Ok(rx.recv()??.map(|p| (p, importing())));
            }
            if !importing() {
                let packet = self.deferred.pop_front().unwrap();
                self.used -= packet.len() + std::mem::size_of::<Vec<u8>>();
                return Ok(Some((packet, false)));
            }
            match rx.recv_timeout(Duration::from_millis(15)) {
                Ok(next) => return Ok(next?.map(|p| (p, true))),
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(e) => return Err(e.into()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parked_frames_are_bounded_and_fifo_after_handoff() -> Result<()> {
        let (tx, rx) = mpsc::sync_channel(1);
        let mut queue = Inbox {
            input: Some(rx),
            ..Default::default()
        };
        for n in 0..512 {
            queue.defer(vec![(n % 127) as u8; n + 1])?;
        }
        assert!(queue.defer(vec![0; LIMIT]).is_err());
        tx.send(Ok(Some(vec![1, 2, 3])))?;
        for n in 0..512 {
            assert_eq!(
                queue.next(None)?,
                Some((vec![(n % 127) as u8; n + 1], false))
            );
        }
        assert_eq!(queue.used, 0);
        assert_eq!(queue.next(None)?, Some((vec![1, 2, 3], false)));
        Ok(())
    }
    #[test]
    fn durable_reads_and_writes_do_not_park_foreground_messages() {
        for (op, i, wait) in [
            ("panel", json!({"method":"updateSettings"}), true),
            ("panel", json!({"method":"purgeMemory"}), true),
            (
                "panel",
                json!({"method":"list","input":{"scope":"global"}}),
                true,
            ),
            (
                "panel",
                json!({"method":"list","input":{"withUsage":true}}),
                false,
            ),
            (
                "panel",
                json!({"method":"semanticModel","input":{"action":"prepare"}}),
                true,
            ),
            (
                "panel",
                json!({"method":"semanticModel","input":{"action":"status"}}),
                false,
            ),
            ("panel", json!({"method":"stats"}), false),
            ("panel", json!({"method":"activity"}), false),
            ("maintenance", Value::Null, true),
            ("recall", Value::Null, false),
            ("event", json!({"type":"turn/end"}), false),
            ("poll", Value::Null, false),
        ] {
            assert_eq!(Runtime::requires_database(op, &i), wait, "{op} {i}");
        }
    }
}
