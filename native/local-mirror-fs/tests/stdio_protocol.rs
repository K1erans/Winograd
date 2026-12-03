use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

fn read(r: &mut impl BufRead) -> Value {
    let mut s = String::new();
    assert!(r.read_line(&mut s).unwrap() > 0);
    serde_json::from_str(&s).unwrap()
}

fn send(w: &mut impl Write, v: Value) {
    serde_json::to_writer(&mut *w, &v).unwrap();
    w.write_all(b"\n").unwrap();
    w.flush().unwrap();
}

fn wait(r: &mut impl BufRead, kind: &str, req: &str) -> Value {
    loop {
        let m = read(r);
        if m["type"] == kind && m["requestId"] == req {
            return m;
        }
    }
}

#[test]
fn stdio_ndjson_protocol_end_to_end() {
    let dir = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("stdio");
    let _ = fs::remove_dir_all(&dir);
    let r = dir.as_path();
    fs::create_dir_all(r.join("src")).unwrap();
    fs::write(r.join("src/index.ts"), "export const v = 1;\n").unwrap();
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_local-mirror-fs"));
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut inp = child.stdin.take().unwrap();
    let mut out = BufReader::new(child.stdout.take().unwrap());

    let hello = read(&mut out);
    assert_eq!(hello["type"], "hello");
    assert_eq!(hello["version"], 1);

    // Audit 4 M2: watch_failed carries both requestId and watchId.
    let bad = json!({"version":1,"type":"watch","requestId":"rb","watchId":"wb","root":r.join("missing")});
    send(&mut inp, bad);
    let err = wait(&mut out, "error", "rb");
    assert_eq!(err["code"], "watch_failed");
    assert_eq!(err["watchId"], "wb");

    let wcmd = json!({"version":1,"type":"watch","requestId":"rw","watchId":"w1","root":r,"recursive":true,"settleMs":30});
    send(&mut inp, wcmd);
    assert_eq!(wait(&mut out, "watchAck", "rw")["mode"], "native");

    fs::write(r.join("src/index.ts"), "export const v = 2;\n").unwrap();
    loop {
        let m = read(&mut out);
        if m["type"] == "changes" && m["watchId"] == "w1" {
            assert!(
                m["paths"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|p| p == "src/index.ts")
            );
            break;
        }
    }

    send(
        &mut inp,
        json!({"version":1,"type":"scan","requestId":"s1","root":r}),
    );
    let cold = wait(&mut out, "scanResult", "s1");
    assert_eq!(cold["hashedFiles"], 1);
    let e = &cold["entries"][0];
    let c = json!({"src/index.ts":{"sizeBytes":e["sizeBytes"],"mtimeMs":e["mtimeMs"],"ino":e["ino"],"sha256":e["sha256"]}});
    send(
        &mut inp,
        json!({"version":1,"type":"scan","requestId":"s2","root":r,"statCache":c}),
    );
    assert_eq!(wait(&mut out, "scanResult", "s2")["cacheHits"], 1);

    send(
        &mut inp,
        json!({"version":1,"type":"unwatch","requestId":"uw","watchId":"w1"}),
    );
    wait(&mut out, "unwatchAck", "uw");
    send(&mut inp, json!({"version":1,"type":"shutdown"}));
    drop(inp);
    assert!(child.wait().unwrap().success());
}

// Scan workers recurse through rayon's splitter; per-frame stack use must stay small
// enough that work-stealing depth can't overflow a worker stack.
#[test]
fn scan_survives_small_worker_stacks() {
    let dir = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("small-stack");
    let _ = fs::remove_dir_all(&dir);
    for i in 0..4000 {
        let p = dir.join(format!("pkg-{}/src/f-{i}.ts", i % 10));
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, format!("export const v_{i} = {i};\n")).unwrap();
    }
    let mut child = Command::new(env!("CARGO_BIN_EXE_local-mirror-fs"))
        .env("RUST_MIN_STACK", "262144")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut inp = child.stdin.take().unwrap();
    let mut out = BufReader::new(child.stdout.take().unwrap());
    assert_eq!(read(&mut out)["type"], "hello");
    send(
        &mut inp,
        json!({"version":1,"type":"scan","requestId":"s","root":dir}),
    );
    assert_eq!(wait(&mut out, "scanResult", "s")["hashedFiles"], 4000);
    drop(inp);
    assert!(child.wait().unwrap().success());
}
