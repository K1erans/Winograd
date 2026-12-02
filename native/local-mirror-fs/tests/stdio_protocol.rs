use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

fn read_json_line(reader: &mut impl BufRead) -> Value {
    let mut line = String::new();
    let n = reader.read_line(&mut line).expect("read stdout line");
    assert!(n > 0, "unexpected EOF from local-mirror-fs helper");
    serde_json::from_str(&line).expect("valid JSON line from helper")
}

fn send_json_line(writer: &mut impl Write, value: &Value) {
    serde_json::to_writer(&mut *writer, value).expect("write JSON command");
    writer.write_all(b"\n").expect("write newline");
    writer.flush().expect("flush stdin");
}

#[test]
fn stdio_ndjson_protocol_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/index.ts"), "export const v = 1;\n").unwrap();

    let bin = env!("CARGO_BIN_EXE_local-mirror-fs");
    let mut child = Command::new(bin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn local-mirror-fs binary");

    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());

    // 1. Hello banner
    let hello = read_json_line(&mut stdout);
    assert_eq!(hello["type"], "hello");
    assert_eq!(hello["version"], 1);
    assert_eq!(hello["capabilities"]["overflowDetection"], true);
    assert_eq!(hello["capabilities"]["parallelScan"], true);

    // 2. Watch root
    send_json_line(
        &mut stdin,
        &json!({
            "version": 1,
            "type": "watch",
            "requestId": "req-watch-1",
            "watchId": "w1",
            "root": root.to_string_lossy(),
            "recursive": true,
            "settleMs": 50
        }),
    );
    let ack = read_json_line(&mut stdout);
    assert_eq!(ack["type"], "watchAck");
    assert_eq!(ack["requestId"], "req-watch-1");
    assert_eq!(ack["watchId"], "w1");
    assert_eq!(ack["mode"], "native");

    // 3. Atomic save via writeAtomic + verify coalesced change event
    let target_path = root.join("src/index.ts");
    send_json_line(
        &mut stdin,
        &json!({
            "version": 1,
            "type": "writeAtomic",
            "requestId": "req-write-1",
            "path": target_path.to_string_lossy(),
            "contentBase64": BASE64_STANDARD.encode("export const v = 2;\n"),
            "executable": false
        }),
    );

    let mut saw_write_ok = false;
    let mut saw_change = false;
    while !(saw_write_ok && saw_change) {
        let msg = read_json_line(&mut stdout);
        if msg["type"] == "opResult" && msg["requestId"] == "req-write-1" {
            assert_eq!(msg["ok"], true);
            saw_write_ok = true;
        } else if msg["type"] == "changes" && msg["watchId"] == "w1" {
            let paths = msg["paths"].as_array().unwrap();
            assert!(paths.iter().any(|p| p == "src/index.ts"));
            saw_change = true;
        }
    }

    // 4. Cold scan + warm stat-cache scan
    send_json_line(
        &mut stdin,
        &json!({
            "version": 1,
            "type": "scan",
            "requestId": "req-scan-cold",
            "root": root.to_string_lossy()
        }),
    );
    let cold_scan = loop {
        let msg = read_json_line(&mut stdout);
        if msg["type"] == "scanResult" && msg["requestId"] == "req-scan-cold" {
            break msg;
        }
    };
    assert_eq!(cold_scan["hashedFiles"], 1);
    assert_eq!(cold_scan["cacheHits"], 0);
    let entry = &cold_scan["entries"][0];
    assert_eq!(entry["relativePath"], "src/index.ts");

    send_json_line(
        &mut stdin,
        &json!({
            "version": 1,
            "type": "scan",
            "requestId": "req-scan-warm",
            "root": root.to_string_lossy(),
            "statCache": {
                "src/index.ts": {
                    "sizeBytes": entry["sizeBytes"],
                    "mtimeMs": entry["mtimeMs"],
                    "ino": entry["ino"],
                    "sha256": entry["sha256"]
                }
            }
        }),
    );
    let warm_scan = loop {
        let msg = read_json_line(&mut stdout);
        if msg["type"] == "scanResult" && msg["requestId"] == "req-scan-warm" {
            break msg;
        }
    };
    assert_eq!(warm_scan["cacheHits"], 1);
    assert_eq!(warm_scan["hashedFiles"], 0);

    // 5. CoW clone
    let cloned_path = root.join("src/cloned.ts");
    send_json_line(
        &mut stdin,
        &json!({
            "version": 1,
            "type": "cloneCow",
            "requestId": "req-cow-1",
            "src": target_path.to_string_lossy(),
            "dst": cloned_path.to_string_lossy()
        }),
    );
    let cow_res = loop {
        let msg = read_json_line(&mut stdout);
        if msg["type"] == "opResult" && msg["requestId"] == "req-cow-1" {
            break msg;
        }
    };
    assert_eq!(cow_res["ok"], true);
    assert_eq!(
        fs::read_to_string(&cloned_path).unwrap(),
        "export const v = 2;\n"
    );

    // 5b. Two-step case-only rename over stdio
    let renamed_case_path = root.join("src/Cloned.ts");
    send_json_line(
        &mut stdin,
        &json!({
            "version": 1,
            "type": "renameCaseSafe",
            "requestId": "req-rename-1",
            "from": cloned_path.to_string_lossy(),
            "to": renamed_case_path.to_string_lossy()
        }),
    );
    let rename_res = loop {
        let msg = read_json_line(&mut stdout);
        if msg["type"] == "opResult" && msg["requestId"] == "req-rename-1" {
            break msg;
        }
    };
    assert_eq!(rename_res["ok"], true);
    assert_eq!(
        fs::read_to_string(&renamed_case_path).unwrap(),
        "export const v = 2;\n"
    );

    // 6. Unwatch & Shutdown
    send_json_line(
        &mut stdin,
        &json!({
            "version": 1,
            "type": "unwatch",
            "requestId": "req-unwatch-1",
            "watchId": "w1"
        }),
    );
    loop {
        let msg = read_json_line(&mut stdout);
        if msg["type"] == "unwatchAck" && msg["requestId"] == "req-unwatch-1" {
            break;
        }
    }

    send_json_line(&mut stdin, &json!({ "version": 1, "type": "shutdown" }));
    drop(stdin);
    let status = child.wait().expect("wait for helper shutdown");
    assert!(status.success());
}
