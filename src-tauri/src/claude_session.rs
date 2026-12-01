//! A conversation owns the CLI transport; a turn owns only its event receiver.
//! Keeping stdin open at a result boundary also keeps stdio MCP children alive.
use crate::{mcp_control::McpControl, platform};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, Command},
    sync::{broadcast, mpsc, watch, Mutex},
    time::{sleep_until, timeout, Duration, Instant},
};
use uuid::Uuid;

pub type Input = Arc<Mutex<Option<ChildStdin>>>;
pub enum Event {
    Stdout(String),
    Stderr(String),
    Complete,
    Exit {
        success: bool,
        code: Option<i32>,
        error: Option<String>,
    },
}
#[derive(Clone)]
pub enum IdleEvent {
    Task(Value),
    Response(String),
    InteractionNeedsTurn,
}
enum Request {
    Turn {
        prompt: String,
        events: mpsc::Sender<Event>,
    },
    Interrupt,
    Close,
}
pub struct Session {
    pub pid: u32,
    pub input: Input,
    pub control: Arc<McpControl>,
    alive: Arc<AtomicBool>,
    closed: watch::Receiver<bool>,
    requests: mpsc::Sender<Request>,
    idle_events: broadcast::Sender<IdleEvent>,
}

pub async fn write(input: &Input, message: &Value) -> Result<(), String> {
    let mut guard = input.lock().await;
    let stdin = guard
        .as_mut()
        .ok_or("Claude is no longer accepting input")?;
    let mut line = serde_json::to_vec(message).map_err(|e| e.to_string())?;
    line.push(b'\n');
    timeout(Duration::from_secs(10), async {
        stdin.write_all(&line).await?;
        stdin.flush().await
    })
    .await
    .map_err(|_| "Claude input timed out".to_string())?
    .map_err(|e| e.to_string())
}

impl Session {
    pub async fn spawn(mut command: Command) -> Result<Arc<Self>, String> {
        command
            .kill_on_drop(true)
            .env("CLAUDE_CODE_SDK_READS_SESSION_STATE", "1");
        let mut child = command
            .spawn()
            .map_err(|e| format!("Claude couldn't start: {e}"))?;
        let pid = child.id().ok_or("Claude process id unavailable")?;
        let input = Arc::new(Mutex::new(child.stdin.take()));
        let stdout = child.stdout.take().ok_or("Claude stdout unavailable")?;
        let stderr = child.stderr.take().ok_or("Claude stderr unavailable")?;
        let (requests, mut receiver) = mpsc::channel(8);
        let (closed_tx, closed) = watch::channel(false);
        let (idle_events, _) = broadcast::channel(32);
        let session = Arc::new(Self {
            pid,
            input,
            closed,
            requests,
            idle_events: idle_events.clone(),
            control: Arc::default(),
            alive: Arc::new(AtomicBool::new(true)),
        });
        write(
            &session.input,
            &json!({"type":"control_request", "request_id":Uuid::new_v4().to_string(),
            "request":{"subtype":"initialize","hooks":{},"sdkMcpServers":[],"supportedDialogKinds":[]}}),
        )
        .await?;
        let input = session.input.clone();
        let control = session.control.clone();
        let alive = session.alive.clone();
        tauri::async_runtime::spawn(async move {
            let mut stdout = BufReader::new(stdout).lines();
            let mut stderr = BufReader::new(stderr).lines();
            let mut stdout_done = false;
            let mut stderr_done = false;
            let mut active: Option<mpsc::Sender<Event>> = None;
            let mut init: Option<String> = None;
            let mut session_state = None;
            let mut result_seen = false;
            let mut agents = HashSet::new();
            let mut deadline = None;
            let mut closing = false;
            let mut failure = None;
            let status = loop {
                tokio::select! {
                    biased;
                    _ = sleep_until(deadline.unwrap_or_else(|| Instant::now() + Duration::from_secs(86400))), if deadline.is_some() => {
                        // An unresponsive interrupt/EOF must not strand the conversation or its children.
                        if !closing { failure = Some("Claude did not acknowledge the interrupt before the timeout".into()); }
                        let _ = platform::kill_process_tree(pid);
                        break child.wait().await;
                    }
                    request = receiver.recv(), if !closing => match request {
                        Some(Request::Turn { prompt, events }) if active.is_none() => {
                            active = Some(events);
                            result_seen = false;
                            if let (Some(events), Some(init)) = (&active, &init) {
                                let _ = events.send(Event::Stdout(init.clone())).await;
                            }
                            if let Err(error) = write(&input, &json!({"type":"user", "message":{"role":"user","content":prompt},
                                "parent_tool_use_id":null,"uuid":Uuid::new_v4().to_string()})).await {
                                failure = Some(error);
                                closing = true;
                                deadline = Some(Instant::now());
                            }
                        }
                        Some(Request::Turn { events, .. }) => {
                            let _ = events.send(Event::Exit { success:false, code:None, error:Some("Claude is already working in this conversation".into()) }).await;
                        }
                        Some(Request::Interrupt) if active.is_some() => {
                            // Interrupt the turn through the protocol, retaining the MCP transport.
                            if let Err(error) = write(&input, &json!({"type":"control_request","request_id":Uuid::new_v4().to_string(),"request":{"subtype":"interrupt"}})).await {
                                failure = Some(error);
                            }
                            deadline.get_or_insert(Instant::now() + Duration::from_secs(10));
                        }
                        Some(Request::Interrupt) => {}
                        Some(Request::Close) | None => {
                            closing = true;
                            input.lock().await.take();
                            deadline = Some(Instant::now() + Duration::from_secs(3));
                        }
                    },
                    line = stdout.next_line(), if !stdout_done => match line {
                        Ok(Some(line)) => {
                            let payload = serde_json::from_str::<Value>(&line).unwrap_or(Value::Null);
                            control.receive(&payload);
                            if payload["type"] == "system" && payload["subtype"] == "init" { init = Some(line.clone()); }
                            if payload["type"] == "system" && payload["subtype"] == "session_state_changed" {
                                session_state = match payload["state"].as_str() {
                                    Some("idle") => Some(false),
                                    Some("running" | "requires_action") => Some(true),
                                    _ => session_state,
                                };
                            }
                            if payload["type"] == "system" {
                                if let Some(id) = payload["task_id"].as_str() {
                                    match payload["subtype"].as_str() {
                                        Some("task_started") if matches!(payload["task_type"].as_str(),
                                            Some("local_agent" | "local_workflow")) && payload["ambient"] != true && payload["skip_transcript"] != true => {
                                            agents.insert(id.to_string());
                                        }
                                        Some("task_notification") => {
                                            agents.remove(id);
                                            if active.is_none() && !closing && payload["ambient"] != true && payload["skip_transcript"] != true {
                                                let _ = idle_events.send(IdleEvent::Task(payload.clone()));
                                            }
                                        }
                                        Some("task_updated") if matches!(payload["patch"]["status"].as_str(),
                                            Some("completed" | "failed" | "stopped")) => {
                                            agents.remove(id);
                                        }
                                        _ => {}
                                    }
                                }
                            }
                            if let Some(events) = &active {
                                result_seen |= payload["type"] == "result";
                                let _ = events.send(Event::Stdout(line)).await;
                            }
                            if active.is_none() && !closing && payload["type"] == "result" && payload["is_error"] != true {
                                if let Some(text) = payload["result"].as_str().filter(|text| !text.trim().is_empty()) {
                                    let _ = idle_events.send(IdleEvent::Response(text.to_owned()));
                                }
                            }
                            if active.is_none() && !closing && payload["type"] == "control_request" {
                                if let Some(id) = payload["request_id"].as_str() {
                                    // A spontaneous follow-up has no user turn to own a
                                    // consent dialog. Do not let it strand the connection.
                                    let response = match payload["request"]["subtype"].as_str() {
                                        Some("can_use_tool") => Some(json!({
                                            "behavior":"deny", "message":"Start a new conversation turn to request approval."
                                        })),
                                        Some("elicitation") => Some(json!({"action":"decline"})),
                                        _ => None,
                                    };
                                    if let Some(response) = response {
                                        let answer = json!({"type":"control_response","response":{
                                            "subtype":"success","request_id":id,"response":response
                                        }});
                                        let _ = write(&input, &answer).await;
                                        let _ = idle_events.send(IdleEvent::InteractionNeedsTurn);
                                    }
                                }
                            }
                            // Older CLIs only have result; newer CLIs may keep the
                            // session running to finish background work after it.
                            if result_seen && session_state != Some(true) && agents.is_empty() {
                                result_seen = false;
                                if !closing { deadline = None; }
                                if let Some(events) = active.take() { let _ = events.send(Event::Complete).await; }
                            }
                        }
                        Ok(None) => stdout_done = true,
                        Err(error) => { stdout_done = true; failure = Some(error.to_string()); closing = true; deadline = Some(Instant::now()); }
                    },
                    line = stderr.next_line(), if !stderr_done => match line {
                        Ok(Some(line)) => { if let Some(events) = &active { let _ = events.send(Event::Stderr(line)).await; } }
                        Ok(None) => stderr_done = true,
                        Err(error) => { stderr_done = true; failure = Some(error.to_string()); }
                    },
                    status = child.wait() => break status,
                }
            };
            alive.store(false, Ordering::Release);
            let _ = closed_tx.send(true);
            control.close();
            input.lock().await.take();
            if let Some(events) = active {
                let (success, code, error) = match status {
                    Ok(status) => (status.success(), status.code(), failure),
                    Err(error) => (false, None, Some(error.to_string())),
                };
                let _ = events
                    .send(Event::Exit {
                        success,
                        code,
                        error,
                    })
                    .await;
            }
        });
        Ok(session)
    }

    pub fn idle_events(&self) -> broadcast::Receiver<IdleEvent> {
        self.idle_events.subscribe()
    }

    pub async fn closed(&self) {
        let mut closed = self.closed.clone();
        let _ = closed.wait_for(|closed| *closed).await;
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
    }
    pub fn begin(&self, prompt: String) -> Result<mpsc::Receiver<Event>, String> {
        if !self.is_alive() {
            return Err("Claude session has exited; send the message again".into());
        }
        let (events, receiver) = mpsc::channel(256);
        self.requests
            .try_send(Request::Turn { prompt, events })
            .map_err(|_| "Claude session is unavailable".to_string())?;
        Ok(receiver)
    }
    pub fn interrupt(&self) -> Result<(), String> {
        self.requests
            .try_send(Request::Interrupt)
            .map_err(|_| "Claude session is unavailable".into())
    }
    pub fn request_close(&self) {
        if self.requests.try_send(Request::Close).is_err() {
            self.terminate();
        }
    }
    pub async fn close(&self) {
        let _ = self.requests.send(Request::Close).await;
        // No polling while idle. Shutdown alone waits for bounded process cleanup.
        let _ = timeout(Duration::from_secs(5), async {
            while self.is_alive() {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await;
        if self.is_alive() {
            self.terminate();
        }
    }
    pub fn terminate(&self) {
        if self.is_alive() {
            let _ = platform::kill_process_tree(self.pid);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::HashMap, path::Path};

    async fn fixture(args: &[&str]) -> Arc<Session> {
        let environment: HashMap<String, String> = std::env::vars().collect();
        let resolved = platform::resolve_command("node", &environment)
            .expect("Node.js is required for lifecycle tests");
        let mut command = resolved.command();
        command
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/claude-session.mjs"))
            .args(args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        #[cfg(unix)]
        command.process_group(0);
        Session::spawn(command).await.unwrap()
    }
    async fn collect(mut events: mpsc::Receiver<Event>) -> (String, bool) {
        timeout(Duration::from_secs(60), async {
            let mut result = String::new();
            while let Some(event) = events.recv().await {
                match event {
                    Event::Stdout(line) => {
                        let value: Value = serde_json::from_str(&line).unwrap();
                        if value["type"] == "result" {
                            assert_ne!(value["is_error"], true, "{value}");
                            result = value["result"].as_str().unwrap_or_default().into();
                        }
                    }
                    Event::Complete => return (result, true),
                    Event::Exit { .. } => return (result, false),
                    Event::Stderr(line) => eprintln!("fixture stderr: {line}"),
                }
            }
            (result, false)
        })
        .await
        .expect("turn must finish within timeout")
    }
    #[tokio::test]
    async fn waits_for_idle_after_intermediate_results() {
        let session = fixture(&[]).await;
        let (result, completed) = collect(session.begin("background-result".into()).unwrap()).await;
        assert!(completed);
        assert_eq!(result, "Background finished");
        assert!(session.is_alive());
        session.close().await;
    }

    #[tokio::test]
    async fn reports_a_late_shell_completion_without_blocking_the_turn() {
        let session = fixture(&[]).await;
        let mut notices = session.idle_events();
        let (result, completed) =
            collect(session.begin("late-background-shell".into()).unwrap()).await;
        assert!(completed);
        assert_eq!(result, "Shell started");
        let notice = timeout(Duration::from_secs(2), notices.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(notice, IdleEvent::Task(task) if task["summary"] == "Shell done"));
        let reply = timeout(Duration::from_secs(2), notices.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(reply, IdleEvent::Response(text) if text == "The shell completed"));
        assert!(session.is_alive());
        session.close().await;
    }

    #[tokio::test]
    async fn reuses_one_process_across_turns_interrupts_and_repeated_submissions() {
        let session = fixture(&[]).await;
        for number in 1..=20 {
            let (result, completed) = collect(session.begin("hello".into()).unwrap()).await;
            assert!(completed);
            assert_eq!(result, format!("{number}:{}:hello", session.pid));
            assert!(session.is_alive());
        }
        let first = session.begin("hang".into()).unwrap();
        let duplicate = session.begin("duplicate".into()).unwrap();
        assert!(!collect(duplicate).await.1);
        session.interrupt().unwrap();
        assert!(collect(first).await.1);
        assert!(collect(session.begin("again".into()).unwrap())
            .await
            .0
            .starts_with("21:"));
        session.close().await;
        assert!(!session.is_alive());
        assert!(session.begin("stale".into()).is_err());
    }
    #[tokio::test]
    async fn reports_unexpected_exit_and_bounds_unresponsive_interrupts() {
        let session = fixture(&[]).await;
        assert!(!collect(session.begin("crash".into()).unwrap()).await.1);
        assert!(!session.is_alive());
        let session = fixture(&["--ignore-interrupt"]).await;
        let events = session.begin("hang".into()).unwrap();
        session.interrupt().unwrap();
        assert!(!collect(events).await.1);
        assert!(!session.is_alive());
    }
    #[tokio::test]
    #[ignore = "uses the locally configured Claude provider and real Playwright"]
    async fn real_claude_and_playwright_retain_browser_between_turns() {
        let environment = platform::login_environment().await;
        let claude =
            platform::resolve_command("claude", &environment).expect("Claude Code installed");
        let node = platform::resolve_command("node", &environment).unwrap();
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let config = json!({"mcpServers":{"playwright":{"command":node.path(), "args":[
            root.join("node_modules/@playwright/mcp/cli.js"), std::path::PathBuf::from("--headless"),
            "--isolated", "--browser", std::env::var("CLAUDE_DESK_TEST_BROWSER").unwrap_or("chromium".into())
        ]}}});
        let mut command = claude.command();
        command
            .envs(environment)
            .current_dir(std::env::temp_dir())
            .args([
                "--print",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                "--replay-user-messages",
                "--permission-prompt-tool",
                "stdio",
                "--permission-mode",
                "bypassPermissions",
                "--strict-mcp-config",
                "--mcp-config",
                &config.to_string(),
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        #[cfg(unix)]
        command.process_group(0);
        let session = Session::spawn(command).await.unwrap();
        let first = collect(session.begin("Use Playwright MCP browser_navigate to open about:blank, then browser_evaluate to set window.claudeDeskNonce='same-live-page'. Do not close the browser. Reply READY. Use no other tools.".into()).unwrap()).await;
        assert!(
            first.1 && first.0.contains("READY"),
            "first browser turn failed: {}",
            first.0
        );
        let mut compact = session.begin("/compact Preserve the open Playwright page and its in-memory test value. Do not call browser_close.".into()).unwrap();
        let confirmed = timeout(Duration::from_secs(90), async {
            let mut confirmed = false;
            while let Some(event) = compact.recv().await {
                match event {
                    Event::Stdout(line) => {
                        let value: Value = serde_json::from_str(&line).unwrap();
                        confirmed |= value["subtype"] == "compact_boundary"
                            || value["compact_result"] == "success";
                    }
                    Event::Complete => return confirmed,
                    Event::Exit { .. } => return false,
                    Event::Stderr(_) => {}
                }
            }
            false
        })
        .await
        .unwrap();
        assert!(
            confirmed && session.is_alive(),
            "compaction did not complete on the live transport"
        );
        let second = collect(session.begin("Use Playwright MCP browser_evaluate to read window.claudeDeskNonce from the existing page, without navigation. Reply only with its value. Do not close the browser.".into()).unwrap()).await;
        assert!(
            second.1 && second.0.contains("same-live-page"),
            "live page was lost: {}",
            second.0
        );
        assert!(session.is_alive());
        session.close().await;
        assert!(!session.is_alive());
    }

    #[tokio::test]
    #[ignore = "requires installed Playwright Chromium; run explicitly in desktop CI"]
    async fn real_playwright_preserves_page_state_tabs_and_conversation_isolation() {
        let first = fixture(&["--playwright"]).await;
        let second = fixture(&["--playwright"]).await;
        assert!(collect(first.begin("open".into()).unwrap())
            .await
            .0
            .contains("same-live-page"));
        assert!(collect(first.begin("check".into()).unwrap())
            .await
            .0
            .contains("same-live-page"));
        for _ in 0..2 {
            assert!(collect(first.begin("/compact".into()).unwrap()).await.1);
            assert!(collect(first.begin("check".into()).unwrap())
                .await
                .0
                .contains("same-live-page"));
        }
        // A different conversation has a separate browser, without first's in-memory variable.
        assert!(!collect(second.begin("check".into()).unwrap())
            .await
            .0
            .contains("same-live-page"));
        let interrupted = first.begin("hang".into()).unwrap();
        first.interrupt().unwrap();
        assert!(collect(interrupted).await.1);
        assert!(collect(first.begin("check".into()).unwrap())
            .await
            .0
            .contains("same-live-page"));
        collect(first.begin("new-tab".into()).unwrap()).await;
        let tabs = collect(first.begin("tabs".into()).unwrap()).await.0;
        assert!(tabs.contains("1:"), "expected two preserved tabs: {tabs}");
        first.close().await;
        second.close().await;
        assert!(!first.is_alive() && !second.is_alive());
    }
}
