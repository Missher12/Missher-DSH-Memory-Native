//! Loopback only. Each invocation has a new random bearer, with no credential
//! in request paths. Close after one request, never serve arbitrary files.
use super::*;
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};
use subtle::ConstantTimeEq;
pub struct Local {
    link: String,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}
impl Drop for Local {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(h) = self.worker.take() {
            let _ = h.join();
        }
    }
}
// One service per profile. The control file contains only an instance
// identifier. Access tokens stay in memory. A crash releases the OS lock.
fn control(root: &Path) -> Result<fs::File> {
    let p = root.join(".memory3/share.owner");
    ensure!(!p.is_symlink(), "sharing control symlink");
    Ok(fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(p)?)
}
fn external(root: &Path, request_stop: bool) -> Result<bool> {
    let mut owner = control(root)?;
    match owner.try_lock() {
        Ok(()) => return Ok(false),
        Err(fs::TryLockError::WouldBlock) => {}
        Err(fs::TryLockError::Error(e)) => return Err(e.into()),
    }
    if !request_stop {
        return Ok(true);
    }
    let mut id = String::new();
    Read::by_ref(&mut owner).take(33).read_to_string(&mut id)?;
    ensure!(
        id.len() == 32 && id.bytes().all(|c| c.is_ascii_hexdigit()),
        "共享服务正在初始化"
    );
    let path = root.join(".memory3").join(format!("share-stop-{id}"));
    if !path.try_exists()? {
        fs::File::create_new(path)?;
    }
    for _ in 0..120 {
        if owner.try_lock().is_ok() {
            return Ok(false);
        }
        thread::sleep(Duration::from_millis(25))
    }
    bail!("共享服务尚未退出")
}
impl Engine {
    pub fn sharing(&mut self, i: &Value) -> Result<Value> {
        if self.local.as_ref().is_some_and(|l| {
            l.worker
                .as_ref()
                .is_none_or(thread::JoinHandle::is_finished)
        }) {
            self.local = None
        }
        match s(i, "action") {
            "stop" => {
                self.local = None;
                external(&self.root, true)?;
            }
            "status" => {}
            "start" => {
                if self.local.is_none() {
                    self.local = Some(start(&self.root)?)
                }
                return Ok(json!({"running":true,"url":self.local.as_ref().unwrap().link}));
            }
            _ => bail!("unknown sharing action"),
        }
        Ok(json!({"running":self.local.is_some()||external(&self.root,false)?}))
    }
}
fn start(root: &Path) -> Result<Local> {
    let mut owner = control(root)?;
    owner
        .try_lock()
        .map_err(|_| anyhow::anyhow!("此配置已打开本机共享"))?;
    let path = root.join(".memory3/memory.sqlite");
    ensure!(!path.is_symlink(), "invalid database path");
    let mut db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.execute_batch("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;")?;
    db.busy_timeout(Duration::from_secs(1))?;
    let mut entropy = [0; 32];
    getrandom::fill(&mut entropy).map_err(|_| anyhow::anyhow!("system randomness unavailable"))?;
    let token = sha(entropy);
    let id = &sha(&token)[..32];
    owner.set_len(0)?;
    owner.write_all(id.as_bytes())?;
    let halt = root.join(".memory3").join(format!("share-stop-{id}"));
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let host = listener.local_addr()?.to_string();
    let link = format!("http://{host}/#token={token}");
    let stop = Arc::new(AtomicBool::new(false));
    let signal = stop.clone();
    listener.set_nonblocking(true)?;
    let worker = thread::spawn(move || {
        let _guard = owner;
        while !signal.load(Ordering::Acquire) {
            if halt.exists() {
                let _ = fs::remove_file(&halt);
                break;
            }
            match listener.accept() {
                Ok((mut stream, peer)) if peer.ip().is_loopback() => {
                    let _ = stream.set_nonblocking(false);
                    let budget = Some(Duration::from_millis(800));
                    let _ = stream.set_read_timeout(budget);
                    let _ = stream.set_write_timeout(budget);
                    if handle(&mut db, &mut stream, &host, &token, &signal).is_err() {
                        let _ = error(&mut stream, "400 Bad Request");
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(20))
                }
                _ => break,
            }
        }
    });
    Ok(Local {
        link,
        stop,
        worker: Some(worker),
    })
}
fn send(s: &mut TcpStream, status: &str, kind: &str, body: &[u8]) -> Result<()> {
    write!(
        s,
        "HTTP/1.1 {status}\r\nContent-Type: {kind}; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'\r\n\r\n",
        body.len()
    )?;
    s.write_all(body)?;
    Ok(())
}
fn error(s: &mut TcpStream, status: &str) -> Result<()> {
    send(
        s,
        status,
        "application/json",
        json!({"error":status}).to_string().as_bytes(),
    )
}
fn handle(
    db: &mut Connection,
    stream: &mut TcpStream,
    host: &str,
    token: &str,
    stop: &AtomicBool,
) -> Result<()> {
    let start = std::time::Instant::now();
    let mut bytes = Vec::new();
    let mut chunk = [0; 4096];
    loop {
        ensure!(
            bytes.len() < 65536
                && start.elapsed() < Duration::from_secs(1)
                && !stop.load(Ordering::Acquire),
            "headers too long"
        );
        let n = stream.read(&mut chunk)?;
        ensure!(n != 0, "unexpected EOF");
        bytes.extend_from_slice(&chunk[..n]);
        if bytes.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    let mut headers = [httparse::EMPTY_HEADER; 64];
    let mut req = httparse::Request::new(&mut headers);
    let httparse::Status::Complete(end) = req.parse(&bytes)? else {
        bail!("headers")
    };
    let mut values = HashMap::new();
    for header in req.headers.iter() {
        ensure!(
            values
                .insert(
                    header.name.to_ascii_lowercase(),
                    std::str::from_utf8(header.value)?
                )
                .is_none(),
            "duplicate header"
        )
    }
    ensure!(
        !values.contains_key("transfer-encoding"),
        "chunked unsupported"
    );
    if !share::contract::origin(
        values.get("host").copied().unwrap_or(""),
        stream.local_addr()?.port() as u64,
    ) || values.get("host") != Some(&host)
        || values
            .get("origin")
            .is_some_and(|origin| *origin != format!("http://{host}"))
    {
        return error(stream, "403 Forbidden");
    }
    let method = req.method.context("method")?;
    let path = req.path.context("path")?;
    if method == "GET" {
        let asset = match path {
            "/" => Some(("text/html", "local-sharing.html")),
            "/app.js" => Some(("text/javascript", "local-sharing.js")),
            "/app.css" => Some(("text/css", "local-sharing.css")),
            _ => None,
        };
        if let Some((mime, file)) = asset {
            let asset = std::env::current_exe()?
                .parent()
                .and_then(Path::parent)
                .context("package")?
                .join("web")
                .join(file);
            ensure!(!asset.is_symlink(), "asset");
            return send(stream, "200 OK", mime, &fs::read(asset)?);
        }
    }
    let auth = values.get("authorization").copied().unwrap_or("");
    if auth
        .as_bytes()
        .ct_eq(format!("Bearer {token}").as_bytes())
        .unwrap_u8()
        != 1
    {
        return error(stream, "401 Unauthorized");
    }
    let (endpoint, query) = path.split_once('?').unwrap_or((path, ""));
    let op = endpoint.strip_prefix("/api/").context("operation")?;
    let mut input = json!({});
    if matches!(op, "remember" | "forget") {
        ensure!(
            method == "POST"
                && values
                    .get("content-type")
                    .is_some_and(|t| t.split(';').next() == Some("application/json")),
            "invalid request"
        );
        let n = values
            .get("content-length")
            .context("length")?
            .parse::<usize>()?;
        ensure!(n > 0 && n <= 131072 && bytes.len() <= end + n, "size");
        let mut body = bytes[end..].to_vec();
        let offset = body.len();
        body.resize(n, 0);
        stream.read_exact(&mut body[offset..])?;
        input = serde_json::from_slice(&body)?;
    } else {
        ensure!(method == "GET", "method");
        for (key, val) in form_urlencoded::parse(query.as_bytes()) {
            input[&*key] = json!(val)
        }
    }
    ensure!(!stop.load(Ordering::Acquire), "stopped");
    let response = share::api(db, op, s(&input, "projectKey"), &input)?;
    send(
        stream,
        "200 OK",
        "application/json",
        &serde_json::to_vec(&response)?,
    )
}
