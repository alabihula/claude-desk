use crate::{
    claude_elicitation,
    claude_session::{Event as SessionEvent, IdleEvent, Session},
    claude_session_key::{compatible, session_key},
    context, data, diagnostics, platform, runtime, session_recovery, skills,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::{
    process::ChildStdin,
    sync::Mutex as AsyncMutex,
    time::{sleep, timeout, Duration},
};
use uuid::Uuid;

#[derive(Default)]
pub struct ClaudeProcesses {
    running: Mutex<HashMap<String, RunningProcess>>,
    dispatch: Mutex<HashMap<String, Weak<AsyncMutex<()>>>>,
    retired: Mutex<HashSet<String>>,
}

struct RunningProcess {
    session: Arc<Session>,
    reuse_key: Value,
    busy: bool,
    last_used: std::time::Instant,
    run_id: String,
    input: Arc<AsyncMutex<Option<ChildStdin>>>,
    pending_permissions: Arc<Mutex<HashMap<String, PendingPermission>>>,
    mcp_control: Arc<crate::mcp_control::McpControl>,
}

#[derive(Clone)]
struct PendingPermission {
    input: Value,
    tool_name: String,
    suppress_persistence: bool,
    manual_approval: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum ControlRequestDisposition {
    Question,
    AutoApprove,
    Prompt,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PermissionDecision {
    Deny,
    AllowOnce,
    AllowSessionTool,
    AllowProjectTool,
    AllowProjectServer,
    AllowUserTool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeRequest {
    pub conversation_id: String,
    pub session_id: String,
    pub project_path: String,
    pub prompt: String,
    pub resume: bool,
    #[serde(default)]
    pub recover_media: bool,
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub env: Option<HashMap<String, String>>,
    pub permission_mode: Option<String>,
    pub skill_path: Option<String>,
    pub model: Option<String>,
    pub context_model: Option<String>,
    pub effort: Option<String>,
    pub operation: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ClaudeEvent {
    conversation_id: String,
    run_id: String,
    kind: String,
    data: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeHealth {
    available: bool,
    command: String,
    resolved_path: Option<String>,
    version: Option<String>,
    detected_path: String,
    error: Option<String>,
}

#[tauri::command]
pub async fn check_claude(
    command: Option<String>,
    env: Option<HashMap<String, String>>,
) -> Result<ClaudeHealth, String> {
    let command = command
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "claude".into());
    let mut environment = platform::login_environment().await;
    if let Some(custom) = env {
        environment.extend(custom);
    }
    let detected_path = environment.get("PATH").cloned().unwrap_or_default();
    let Some(resolved) = platform::resolve_command(&command, &environment) else {
        return Ok(ClaudeHealth {
            available: false,
            command,
            resolved_path: None,
            version: None,
            detected_path,
            error: Some("Claude Code command was not found in the detected PATH".into()),
        });
    };
    if let Err(error) = platform::ensure_external_command(&resolved) {
        return Ok(ClaudeHealth {
            available: false,
            command,
            resolved_path: Some(resolved.path().to_string_lossy().to_string()),
            version: None,
            detected_path,
            error: Some(error),
        });
    }
    let mut version_command = resolved.command();
    version_command
        .arg("--version")
        .envs(&environment)
        .kill_on_drop(true);
    let output = match timeout(Duration::from_secs(8), version_command.output()).await {
        Ok(result) => result.map_err(|error| error.to_string())?,
        Err(_) => {
            return Ok(ClaudeHealth {
                available: false,
                command,
                resolved_path: Some(resolved.path().to_string_lossy().to_string()),
                version: None,
                detected_path,
                error: Some("Claude Code version check timed out".into()),
            });
        }
    };
    let version_text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let available =
        output.status.success() && version_text.to_ascii_lowercase().contains("claude code");
    let version = available.then_some(version_text);
    let error = (!available).then(|| {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if stderr.is_empty() {
            "The resolved command did not identify itself as Claude Code".into()
        } else {
            stderr
        }
    });
    Ok(ClaudeHealth {
        available,
        command,
        resolved_path: Some(resolved.path().to_string_lossy().to_string()),
        version,
        detected_path,
        error,
    })
}

fn emit(app: &AppHandle, conversation_id: &str, run_id: &str, kind: &str, data: Value) {
    let _ = app.emit(
        "claude-event",
        ClaudeEvent {
            conversation_id: conversation_id.into(),
            run_id: run_id.into(),
            kind: kind.into(),
            data,
        },
    );
}

async fn write_input(
    input: &Arc<AsyncMutex<Option<ChildStdin>>>,
    message: &Value,
) -> Result<(), String> {
    crate::claude_session::write(input, message).await
}

fn permission_request(payload: &Value) -> Option<(String, PendingPermission, Value)> {
    if payload.get("type").and_then(Value::as_str) != Some("control_request") {
        return None;
    }
    let request = payload.get("request")?;
    if request.get("subtype").and_then(Value::as_str) != Some("can_use_tool") {
        return None;
    }
    let request_id = payload.get("request_id")?.as_str()?.to_string();
    let input = request
        .get("input")
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    let tool_name = request
        .get("tool_name")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .unwrap_or("Tool")
        .to_string();
    let suppress_persistence = request["suppress_always_allow_rule"] == true;
    let manual_approval = request["default_to_no"] == true
        || request["classifier_approvable"] == false
        || request["decision_reason_type"] == "safetyCheck";
    let event = serde_json::json!({
        "suppressPersistence": suppress_persistence,
        "requestId": request_id,
        "toolName": tool_name,
        "displayName": request.get("display_name").and_then(Value::as_str),
        "description": request.get("decision_reason").or_else(|| request.get("description")).and_then(Value::as_str).map(diagnostics::redact_line),
        "decisionReasonType": request.get("decision_reason_type").and_then(Value::as_str),
        "toolUseId": request.get("tool_use_id").and_then(Value::as_str),
        "input": input.clone(),
    });
    Some((
        request_id,
        PendingPermission {
            input,
            tool_name,
            suppress_persistence,
            manual_approval,
        },
        event,
    ))
}

fn control_request_disposition(
    request: &PendingPermission,
    auto_approve_tools: bool,
) -> ControlRequestDisposition {
    if request.tool_name == "AskUserQuestion" {
        ControlRequestDisposition::Question
    } else if auto_approve_tools && !request.manual_approval {
        ControlRequestDisposition::AutoApprove
    } else {
        ControlRequestDisposition::Prompt
    }
}

fn mcp_server_rule(tool_name: &str) -> Option<String> {
    let (server, action) = tool_name.strip_prefix("mcp__")?.split_once("__")?;
    (!server.is_empty() && !action.is_empty()).then(|| format!("mcp__{server}__*"))
}

fn permission_update(
    permission: &PendingPermission,
    decision: PermissionDecision,
) -> Result<Option<Value>, String> {
    let destination = match decision {
        PermissionDecision::AllowSessionTool => "session",
        PermissionDecision::AllowProjectTool | PermissionDecision::AllowProjectServer => {
            "localSettings"
        }
        PermissionDecision::AllowUserTool => "userSettings",
        PermissionDecision::Deny | PermissionDecision::AllowOnce => return Ok(None),
    };
    if permission.suppress_persistence {
        return Err("Claude requested approval for this call only".into());
    }
    if !permission.tool_name.starts_with("mcp__") {
        return Err("Persistent approval is currently limited to MCP tools".into());
    }
    let tool_name = if decision == PermissionDecision::AllowProjectServer {
        mcp_server_rule(&permission.tool_name).ok_or("The MCP server name is invalid")?
    } else {
        permission.tool_name.clone()
    };
    Ok(Some(serde_json::json!({
        "type": "addRules",
        "rules": [{ "toolName": tool_name }],
        "behavior": "allow",
        "destination": destination,
    })))
}

fn permission_response(
    request_id: &str,
    permission: &PendingPermission,
    decision: PermissionDecision,
) -> Result<Value, String> {
    let response = if decision == PermissionDecision::Deny {
        serde_json::json!({
            "behavior": "deny",
            "message": "The user denied this tool request in Claude Desk.",
            "interrupt": false,
        })
    } else {
        let mut response = serde_json::json!({
            "behavior": "allow",
            "updatedInput": permission.input,
        });
        if let Some(update) = permission_update(permission, decision)? {
            response["updatedPermissions"] = serde_json::json!([update]);
        }
        response
    };
    Ok(serde_json::json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": response,
        }
    }))
}

fn question_response(
    request_id: &str,
    request: &PendingPermission,
    answers: HashMap<String, String>,
    cancelled: bool,
) -> Result<Value, String> {
    if request.tool_name != "AskUserQuestion" {
        return Err("This request is not a Claude question".into());
    }
    let response = if cancelled {
        serde_json::json!({
            "behavior": "deny",
            "message": "The user chose not to answer this question in Claude Desk.",
            "interrupt": false,
        })
    } else {
        let questions = request
            .input
            .get("questions")
            .and_then(Value::as_array)
            .ok_or("Claude sent an invalid question request")?;
        if questions.is_empty() || questions.len() > 4 {
            return Err("Claude sent an unsupported number of questions".into());
        }
        for question in questions {
            let prompt = question
                .get("question")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or("Claude sent a question without prompt text")?;
            if answers
                .get(prompt)
                .is_none_or(|answer| answer.trim().is_empty())
            {
                return Err("Every Claude question requires an answer".into());
            }
        }
        let mut updated_input = request.input.clone();
        let input = updated_input
            .as_object_mut()
            .ok_or("Claude sent an invalid question input")?;
        input.insert(
            "answers".into(),
            serde_json::to_value(answers).map_err(|error| error.to_string())?,
        );
        serde_json::json!({
            "behavior": "allow",
            "updatedInput": updated_input,
        })
    };
    Ok(serde_json::json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": response,
        }
    }))
}

#[tauri::command]
pub async fn send_claude(
    app: AppHandle,
    state: State<'_, ClaudeProcesses>,
    mut request: ClaudeRequest,
) -> Result<String, String> {
    let dispatch = state.dispatch_lock(&request.conversation_id)?;
    let _dispatch = dispatch.lock().await;
    {
        let running = state
            .running
            .lock()
            .map_err(|_| "Claude process state is unavailable")?;
        if running
            .get(&request.conversation_id)
            .is_some_and(|process| process.busy)
        {
            return Err("Claude is already working in this conversation".into());
        }
    }

    let mut environment = platform::login_environment().await;
    if let Some(custom) = &request.env {
        environment.extend(custom.clone());
    }
    let context_config_dir = environment
        .get("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            app.path()
                .home_dir()
                .map(context::default_config_dir)
                .unwrap_or_else(|_| PathBuf::from(".claude"))
        });
    let command_name = request
        .command
        .clone()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "claude".into());
    let resolved = platform::resolve_command(&command_name, &environment).ok_or_else(|| {
        format!(
            "Claude Code not found: `{command_name}`. Detected PATH: {}",
            environment.get("PATH").cloned().unwrap_or_default()
        )
    })?;
    platform::ensure_external_command(&resolved)?;
    if !Path::new(&request.project_path).is_dir() {
        return Err("The selected project directory no longer exists".into());
    }

    let permission_mode = request.permission_mode.as_deref().unwrap_or("acceptEdits");
    let allowed_modes = [
        "acceptEdits",
        "auto",
        "manual",
        "dontAsk",
        "plan",
        "bypassPermissions",
    ];
    if !allowed_modes.contains(&permission_mode) {
        return Err("Unsupported Claude permission mode".into());
    }
    let operation = request.operation.as_deref().unwrap_or("chat");
    if !["chat", "compact"].contains(&operation) {
        return Err("Unsupported Claude operation".into());
    }

    let model = runtime::normalize_model(request.model.as_deref())?;
    let context_model = request.context_model.as_deref().unwrap_or_default().trim();
    runtime::normalize_model(Some(context_model))?;
    let context_model = context_model.to_string();
    let effort = runtime::normalize_effort(request.effort.as_deref())?;
    // Validate before replacing a healthy transport: a missing/disabled skill
    // must fail this request without destroying the user's browser session.
    let skill_dir = request
        .skill_path
        .as_deref()
        .map(|path| {
            skills::resolve_external_skill(&app, Path::new(&request.project_path), Path::new(path))
        })
        .transpose()?;
    let project_root =
        fs::canonicalize(&request.project_path).map_err(|error| error.to_string())?;
    let skill_dir = skill_dir.filter(|dir| !dir.starts_with(&project_root));
    // Only an additional, validated directory affects process access. Project
    // skills already fall within the working directory and need no restart.
    request.skill_path = skill_dir
        .as_ref()
        .map(|dir| dir.to_string_lossy().into_owned());
    request.model = model.clone();
    request.effort = effort.clone();
    // Resolve persisted identity, not a queued message's possibly pre-recovery snapshot.
    request.session_id = data::conversation_session(&app, &request.conversation_id)?;
    let mut reuse_key = session_key(&request, &context_config_dir);
    let (reused_session, replaced_session) = {
        let mut running = state
            .running
            .lock()
            .map_err(|_| "Claude process state is unavailable")?;
        if let Some(process) = running.get(&request.conversation_id).filter(|process| {
            compatible(&process.reuse_key, &reuse_key)
                && process.session.is_alive()
                && !request.recover_media
        }) {
            // Retain the actual launch configuration, including already granted
            // skill directories, rather than replacing it with this turn's fields.
            reuse_key = process.reuse_key.clone();
            (Some(process.session.clone()), None)
        } else {
            (
                None,
                running
                    .remove(&request.conversation_id)
                    .map(|process| process.session),
            )
        }
    };
    if let Some(session) = replaced_session {
        session_notice(
            &app,
            &request.conversation_id,
            if request.recover_media {
                "history-recovery"
            } else if session.is_alive() {
                "configuration-changed"
            } else {
                "connection-ended"
            },
        );
        session.close().await;
    }
    let mut recovered_session = false;
    if request.resume && reused_session.is_none() {
        if let Some(session_id) =
            session_recovery::recover(&context_config_dir, &request.session_id)?
        {
            data::replace_conversation_session(
                &app,
                &request.conversation_id,
                &request.session_id,
                &session_id,
            )?;
            request.session_id = session_id;
            reuse_key = session_key(&request, &context_config_dir);
            request.prompt = format!(
                "{}\n\n{}",
                request.prompt,
                session_recovery::RECOVERY_GUIDANCE
            );
            recovered_session = true;
        }
    }
    // Automatic continuation must never resend an unverified poisoned history.
    if request.recover_media && !recovered_session {
        return Err("Could not safely skip image/document content in this session. The original conversation and attachments were preserved.".into());
    }
    let runtime_args = runtime::with_runtime_overrides(
        request.args.clone().unwrap_or_default(),
        model.as_deref(),
        effort.as_deref(),
    );
    let mut command = resolved.command();
    command
        .current_dir(&request.project_path)
        .envs(&environment)
        .args(runtime_args)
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
        ]);
    if let Some(skill_dir) = skill_dir {
        command.arg("--add-dir").arg(skill_dir);
    }
    // Attachments are app-owned copies outside the project working directory.
    let attachment_root = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("attachments");
    fs::create_dir_all(&attachment_root).map_err(|error| error.to_string())?;
    command.arg("--add-dir").arg(attachment_root);
    // Claude's native bypass mode also auto-answers AskUserQuestion with the
    // first option. Keep the callback channel active and auto-approve only
    // ordinary tool requests so product questions still reach the user.
    let auto_approve_tools = permission_mode == "bypassPermissions";
    let effective_permission_mode = if auto_approve_tools {
        "acceptEdits"
    } else {
        permission_mode
    };
    command.args(["--permission-mode", effective_permission_mode]);
    if request.resume {
        command.args(["--resume", &request.session_id]);
    } else {
        command.args(["--session-id", &request.session_id]);
    }
    command
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    // A dedicated process group lets Stop terminate Claude and any tool process it launched.
    #[cfg(unix)]
    command.process_group(0);
    let reused = reused_session.is_some();
    let session = match reused_session {
        Some(session) => session,
        None => Session::spawn(command).await?,
    };
    let pid = session.pid;
    let run_id = Uuid::new_v4().to_string();
    let mut run_diagnostics = diagnostics::RunDiagnostics::new(
        &app,
        diagnostics::RunContext {
            conversation_id: &request.conversation_id,
            run_id: &run_id,
            session_id: &request.session_id,
            resumed: request.resume,
            model: model.clone(),
            effort: effort.clone(),
            permission_mode,
            operation,
        },
    );
    let input = session.input.clone();
    let pending_permissions = Arc::new(Mutex::new(HashMap::new()));
    let mcp_control = session.control.clone();
    let mut events = session.begin(request.prompt.clone())?;
    {
        // Deletion may race the async launch. Hold the tombstone guard through
        // registration so a deleted conversation cannot leave a new idle process.
        let retired = state
            .retired
            .lock()
            .map_err(|_| "Claude process state is unavailable")?;
        if retired.contains(&request.conversation_id) {
            session.terminate();
            return Err("This conversation was deleted before Claude started".into());
        }
        state
            .running
            .lock()
            .map_err(|_| "Claude process state is unavailable")?
            .insert(
                request.conversation_id.clone(),
                RunningProcess {
                    session: session.clone(),
                    reuse_key,
                    busy: true,
                    last_used: std::time::Instant::now(),
                    run_id: run_id.clone(),
                    input: input.clone(),
                    pending_permissions: pending_permissions.clone(),
                    mcp_control: mcp_control.clone(),
                },
            );
    }

    if !reused {
        let watched = session.clone();
        let app = app.clone();
        let id = request.conversation_id.clone();
        let mut idle_events = watched.idle_events();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::select! {
                    _ = watched.closed() => break,
                    event = idle_events.recv() => match event {
                        Ok(event) => {
                            let current = app.try_state::<ClaudeProcesses>().is_some_and(|state| {
                                state.running.lock().is_ok_and(|running| {
                                    running.get(&id).is_some_and(|process| Arc::ptr_eq(&process.session, &watched))
                                })
                            });
                            if current {
                                match event {
                                    IdleEvent::Task(task) => save_background_notice(&app, &id, &task),
                                    IdleEvent::Response(text) => persist_conversation_event(&app, &id, "background_response", "assistant", text),
                                    IdleEvent::InteractionNeedsTurn => persist_notice(&app, &id, "background_notice", "claude-desk:background-task:needs-turn".into()),
                                }
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
            // Busy turns report exit through their own event receiver. Only an
            // unexpected idle exit needs this watcher; explicit releases remove
            // their entry first. This wait has no polling timer.
            let removed = app.try_state::<ClaudeProcesses>().is_some_and(|state| {
                let Ok(mut running) = state.running.lock() else {
                    return false;
                };
                if running
                    .get(&id)
                    .is_some_and(|process| !process.busy && Arc::ptr_eq(&process.session, &watched))
                {
                    running.remove(&id);
                    true
                } else {
                    false
                }
            });
            if removed {
                session_notice(&app, &id, "connection-ended");
            }
        });
    }
    let app_for_task = app.clone();
    let conversation_id = request.conversation_id.clone();
    let session_id = request.session_id.clone();
    let run_for_task = run_id.clone();
    let input_for_task = input.clone();
    let permissions_for_task = pending_permissions.clone();
    let context_model_for_task = context_model.clone();
    tauri::async_runtime::spawn(async move {
        emit(
            &app_for_task,
            &conversation_id,
            &run_for_task,
            "started",
            serde_json::json!({ "pid": pid, "sessionId": session_id, "recoveredSession": recovered_session, "reusedSession": reused }),
        );
        let mut context_window = 0;
        let mut cumulative_tokens = 0;
        let mut stream_usage = context::SessionUsage::default();
        let mut completion = None;
        while let Some(event) = events.recv().await {
            match event {
                SessionEvent::Stdout(line) => {
                    let parsed = serde_json::from_str(&line);
                    let valid_json = parsed.is_ok();
                    let payload = parsed.unwrap_or_else(|_| serde_json::json!({ "text": line }));
                    run_diagnostics.observe_stdout(&line, &payload, valid_json);
                    if payload["type"] == "control_cancel_request" {
                        if let Some(id) = payload["request_id"].as_str() {
                            if let Ok(mut pending) = permissions_for_task.lock() {
                                pending.remove(id);
                            }
                            emit(
                                &app_for_task,
                                &conversation_id,
                                &run_for_task,
                                "interaction_cancelled",
                                serde_json::json!({"requestId": id}),
                            );
                        }
                        continue;
                    }
                    if let Some((request_id, permission, event)) = permission_request(&payload) {
                        let disposition =
                            control_request_disposition(&permission, auto_approve_tools);
                        if disposition == ControlRequestDisposition::AutoApprove {
                            match permission_response(
                                &request_id,
                                &permission,
                                PermissionDecision::AllowOnce,
                            ) {
                                Ok(response) => {
                                    if let Err(error) =
                                        write_input(&input_for_task, &response).await
                                    {
                                        emit(
                                            &app_for_task,
                                            &conversation_id,
                                            &run_for_task,
                                            "error",
                                            serde_json::json!({ "message": error }),
                                        );
                                        session.terminate();
                                    }
                                }
                                Err(error) => emit(
                                    &app_for_task,
                                    &conversation_id,
                                    &run_for_task,
                                    "error",
                                    serde_json::json!({ "message": error }),
                                ),
                            }
                            continue;
                        }
                        if let Ok(mut pending) = permissions_for_task.lock() {
                            pending.insert(request_id, permission);
                        }
                        emit(
                            &app_for_task,
                            &conversation_id,
                            &run_for_task,
                            if disposition == ControlRequestDisposition::Question {
                                "question"
                            } else {
                                "permission"
                            },
                            event,
                        );
                        continue;
                    }
                    if payload["type"] == "control_request"
                        && payload["request"]["subtype"] == "elicitation"
                    {
                        if let Some(id) = payload["request_id"].as_str() {
                            let request = payload["request"].clone();
                            let mut event = request.clone();
                            event["requestId"] = serde_json::json!(id);
                            if request["mode"] == "url" {
                                event["url"] = serde_json::json!(request["url"]
                                    .as_str()
                                    .and_then(claude_elicitation::safe_url)
                                    .map(|url| url.to_string()));
                            }
                            if let Ok(mut pending) = permissions_for_task.lock() {
                                pending.insert(
                                    id.into(),
                                    PendingPermission {
                                        input: request,
                                        tool_name: String::new(),
                                        suppress_persistence: true,
                                        manual_approval: true,
                                    },
                                );
                            }
                            emit(
                                &app_for_task,
                                &conversation_id,
                                &run_for_task,
                                "elicitation",
                                event,
                            );
                        }
                        continue;
                    }
                    if payload["type"] == "control_request" {
                        if let Some(id) = payload["request_id"].as_str() {
                            // Unadvertised dialog kinds have CLI defaults. Other unhandled requests
                            // need a protocol response so the child does not wait indefinitely.
                            if payload["request"]["subtype"] != "request_user_dialog" {
                                let response = serde_json::json!({
                                    "type": "control_response",
                                    "response": {"subtype": "error", "request_id": id, "error": "Unsupported interaction in Claude Desk"}
                                });
                                if write_input(&input_for_task, &response).await.is_err() {
                                    session.terminate();
                                }
                                emit(
                                    &app_for_task,
                                    &conversation_id,
                                    &run_for_task,
                                    "interaction_unsupported",
                                    Value::Null,
                                );
                            }
                        }
                        continue;
                    }
                    stream_usage.observe(&payload);
                    let is_result = payload.get("type").and_then(Value::as_str) == Some("result");
                    if is_result {
                        context_window = context::context_window(payload.get("modelUsage"));
                        cumulative_tokens = context::usage_tokens(payload.get("usage"));
                    }
                    // Successful control responses can contain a large capability payload
                    // that the UI does not render. Only forward normal Claude events.
                    if payload.get("type").and_then(Value::as_str) != Some("control_response") {
                        emit(
                            &app_for_task,
                            &conversation_id,
                            &run_for_task,
                            "stream",
                            payload,
                        );
                    }
                }
                SessionEvent::Stderr(line) => {
                    run_diagnostics.observe_stderr(&line);
                }
                SessionEvent::Complete => {
                    completion = Some((true, None, None, true));
                    break;
                }
                SessionEvent::Exit {
                    success,
                    code,
                    error,
                } => {
                    completion = Some((success, code, error, false));
                    break;
                }
            }
        }
        let (success, code, error, turn_complete) = completion.unwrap_or((
            false,
            None,
            Some("Claude transport closed unexpectedly".into()),
            false,
        ));
        if let Ok(mut pending) = permissions_for_task.lock() {
            pending.clear();
        }
        let previous_context = data::read_context_stats(&app_for_task, &conversation_id)
            .ok()
            .flatten();
        // Slash-command results commonly omit modelUsage and run-level usage.
        // Keep the last known metadata instead of making the context meter regress.
        let effective_context_window = context::context_window_for_model(
            context_window,
            previous_context
                .as_ref()
                .map(|stats| stats.window)
                .unwrap_or(0),
            previous_context
                .as_ref()
                .map(|stats| stats.model.as_str())
                .unwrap_or_default(),
            &context_model_for_task,
        );
        let effective_cumulative_tokens = if cumulative_tokens > 0 {
            cumulative_tokens
        } else {
            previous_context
                .as_ref()
                .map(|stats| stats.cumulative_tokens)
                .unwrap_or(0)
        };
        let mut context_stats = None;
        let mut model_windows = previous_context
            .as_ref()
            .map(|stats| stats.model_windows.clone())
            .unwrap_or_default();
        if !context_model_for_task.is_empty() && effective_context_window > 0 {
            model_windows.insert(context_model_for_task.clone(), effective_context_window);
        }
        let transcript = context::latest_session_usage(&context_config_dir, &session_id)
            .ok()
            .flatten()
            .filter(|usage| {
                !previous_context.as_ref().is_some_and(|saved| {
                    saved.source == "compacted-pending" && !usage.newer_than(&saved.updated_at)
                })
            });
        if let Some(usage) = stream_usage.resolve(transcript) {
            let stats = data::ContextStats {
                conversation_id: conversation_id.clone(),
                tokens: usage.tokens.unwrap_or(0),
                window: effective_context_window,
                cumulative_tokens: effective_cumulative_tokens,
                source: usage.source().into(),
                model: context_model_for_task.clone(),
                model_windows: model_windows.clone(),
                updated_at: Utc::now().to_rfc3339(),
            };
            if data::save_context_stats(&app_for_task, &stats).is_ok() {
                context_stats = Some(stats);
            }
        }
        // A rejected slash command (or a turn with no usage frame) does not
        // invalidate the last measurement. Preserve it, including pending usage.
        let retained_context = previous_context.as_ref().filter(|_| !recovered_session);
        if context_stats.is_none()
            && (context_window > 0 || cumulative_tokens > 0 || retained_context.is_some())
        {
            let stats = data::ContextStats {
                conversation_id: conversation_id.clone(),
                tokens: retained_context.map(|stats| stats.tokens).unwrap_or(0),
                window: effective_context_window,
                cumulative_tokens: effective_cumulative_tokens,
                source: retained_context
                    .map(|stats| stats.source.clone())
                    .unwrap_or_else(|| "provider-cumulative".into()),
                model: context_model_for_task,
                model_windows,
                updated_at: Utc::now().to_rfc3339(),
            };
            if data::save_context_stats(&app_for_task, &stats).is_ok() {
                context_stats = Some(stats);
            }
        }
        if let Some(stats) = context_stats {
            emit(
                &app_for_task,
                &conversation_id,
                &run_for_task,
                "context",
                serde_json::to_value(stats).unwrap_or_else(|_| serde_json::json!({})),
            );
        }
        let mut transport_ended = !turn_complete;
        if let Some(state) = app_for_task.try_state::<ClaudeProcesses>() {
            if let Ok(mut running) = state.running.lock() {
                // A late old process must never remove a replacement session.
                if let Some(process) = running
                    .get_mut(&conversation_id)
                    .filter(|process| process.run_id == run_for_task)
                {
                    process.busy = false;
                    process.last_used = std::time::Instant::now();
                    if !session.is_alive() {
                        transport_ended = true;
                        running.remove(&conversation_id);
                    }
                }
            }
        }
        if transport_ended {
            session_notice(&app_for_task, &conversation_id, "connection-ended");
        }
        if turn_complete {
            run_diagnostics.finish_turn();
        } else {
            run_diagnostics.finish(success, code, error.as_deref());
        }
        let _ = diagnostics::save(&app_for_task, &run_diagnostics);
        if let Some(error) = error {
            emit(
                &app_for_task,
                &conversation_id,
                &run_for_task,
                "error",
                serde_json::json!({"message":error}),
            );
        }
        if let Some(state) = app_for_task.try_state::<ClaudeProcesses>() {
            state.prune_idle(&app_for_task);
        }
        emit(
            &app_for_task,
            &conversation_id,
            &run_for_task,
            if turn_complete {
                "turn_complete"
            } else {
                "exit"
            },
            serde_json::json!({"success":success,"code":code}),
        );
    });
    Ok(run_id)
}

#[tauri::command]
pub async fn respond_claude_permission(
    state: State<'_, ClaudeProcesses>,
    conversation_id: String,
    run_id: String,
    request_id: String,
    decision: PermissionDecision,
) -> Result<(), String> {
    let (input, pending_permissions) = {
        let running = state
            .running
            .lock()
            .map_err(|_| "Claude process state is unavailable")?;
        let process = running
            .get(&conversation_id)
            .ok_or("Claude is no longer waiting for this permission")?;
        if process.run_id != run_id {
            return Err("This permission request belongs to an older Claude run".into());
        }
        (process.input.clone(), process.pending_permissions.clone())
    };
    // Taking the request before the async write makes repeated button clicks idempotent.
    let response = {
        let mut pending = pending_permissions
            .lock()
            .map_err(|_| "Claude permission state is unavailable")?;
        let permission = pending
            .get(&request_id)
            .ok_or("This permission request is no longer pending")?;
        if permission.tool_name == "AskUserQuestion" || permission.tool_name.is_empty() {
            return Err("Claude questions require a structured answer".into());
        }
        let response = permission_response(&request_id, permission, decision)?;
        pending.remove(&request_id);
        response
    };
    write_input(&input, &response).await
}

#[tauri::command]
pub async fn respond_claude_question(
    state: State<'_, ClaudeProcesses>,
    conversation_id: String,
    run_id: String,
    request_id: String,
    answers: HashMap<String, String>,
    cancelled: bool,
) -> Result<(), String> {
    let (input, pending_permissions) = {
        let running = state
            .running
            .lock()
            .map_err(|_| "Claude process state is unavailable")?;
        let process = running
            .get(&conversation_id)
            .ok_or("Claude is no longer waiting for this answer")?;
        if process.run_id != run_id {
            return Err("This question belongs to an older Claude run".into());
        }
        (process.input.clone(), process.pending_permissions.clone())
    };
    let response = {
        let mut pending = pending_permissions
            .lock()
            .map_err(|_| "Claude question state is unavailable")?;
        let request = pending
            .get(&request_id)
            .ok_or("This question is no longer pending")?;
        if request.tool_name != "AskUserQuestion" {
            return Err("This request requires a permission decision".into());
        }
        let response = question_response(&request_id, request, answers, cancelled)?;
        pending
            .remove(&request_id)
            .expect("pending question disappeared");
        response
    };
    write_input(&input, &response).await
}

#[tauri::command]
pub async fn respond_claude_elicitation(
    state: State<'_, ClaudeProcesses>,
    conversation_id: String,
    run_id: String,
    request_id: String,
    action: String,
    content: Value,
) -> Result<(), String> {
    let (input, response) = {
        let running = state
            .running
            .lock()
            .map_err(|_| "Claude process state is unavailable")?;
        let process = running
            .get(&conversation_id)
            .filter(|p| p.run_id == run_id && p.busy)
            .ok_or("This MCP request belongs to an older run")?;
        let mut pending = process
            .pending_permissions
            .lock()
            .map_err(|_| "Claude request state is unavailable")?;
        let request = pending
            .get(&request_id)
            .filter(|request| request.tool_name.is_empty())
            .ok_or("This MCP request is no longer pending")?;
        let response = claude_elicitation::response(&request_id, &request.input, &action, content)?;
        pending.remove(&request_id);
        (process.input.clone(), response)
    };
    write_input(&input, &response).await
}

#[tauri::command]
pub async fn inspect_run_mcp(
    state: State<'_, ClaudeProcesses>,
    conversation_id: String,
    run_id: String,
    reconnect: Option<String>,
) -> Result<Value, String> {
    let (input, control) = {
        let running = state
            .running
            .lock()
            .map_err(|_| "Claude process state unavailable")?;
        let process = running
            .get(&conversation_id)
            .ok_or("Claude run has ended")?;
        if process.run_id != run_id {
            return Err("MCP request belongs to an older run".into());
        }
        (process.input.clone(), process.mcp_control.clone())
    };
    let status = request_mcp_control(
        &input,
        &control,
        serde_json::json!({"subtype":"mcp_status"}),
        10,
    )
    .await?;
    if let Some(name) = reconnect {
        let normalized = crate::mcp_control::server_status(&status)?;
        if !normalized["servers"]
            .as_array()
            .is_some_and(|servers| servers.iter().any(|server| server["name"] == name))
        {
            return Err("MCP server is not part of this Claude run".into());
        }
        request_mcp_control(
            &input,
            &control,
            serde_json::json!({"subtype":"mcp_reconnect", "serverName":name}),
            60,
        )
        .await?;
        let refreshed = request_mcp_control(
            &input,
            &control,
            serde_json::json!({"subtype":"mcp_status"}),
            10,
        )
        .await?;
        return crate::mcp_control::server_status(&refreshed);
    }
    crate::mcp_control::server_status(&status)
}

async fn request_mcp_control(
    input: &Arc<AsyncMutex<Option<ChildStdin>>>,
    control: &crate::mcp_control::McpControl,
    request: Value,
    seconds: u64,
) -> Result<Value, String> {
    let id = Uuid::new_v4().to_string();
    let receiver = control.register(id.clone())?;
    let result = async {
        write_input(
            input,
            &serde_json::json!({"type":"control_request", "request_id":id, "request":request}),
        )
        .await?;
        timeout(Duration::from_secs(seconds), receiver)
            .await
            .map_err(|_| {
                "MCP request timed out; this Claude Code version may not support it".to_string()
            })?
            .map_err(|_| "Claude run ended before MCP status was confirmed".to_string())?
    }
    .await;
    control.remove(&id);
    result
}

#[tauri::command]
pub async fn interrupt_claude(
    state: State<'_, ClaudeProcesses>,
    conversation_id: String,
) -> Result<(), String> {
    stop_claude(state, conversation_id)
}

#[tauri::command]
pub fn stop_claude(
    state: State<'_, ClaudeProcesses>,
    conversation_id: String,
) -> Result<(), String> {
    let running = state
        .running
        .lock()
        .map_err(|_| "Claude process state is unavailable")?;
    if let Some(process) = running.get(&conversation_id).filter(|process| process.busy) {
        process.session.interrupt()?;
    }
    Ok(())
}

impl ClaudeProcesses {
    fn dispatch_lock(&self, conversation_id: &str) -> Result<Arc<AsyncMutex<()>>, String> {
        let mut gates = self
            .dispatch
            .lock()
            .map_err(|_| "Claude dispatch state is unavailable")?;
        gates.retain(|_, gate| gate.strong_count() > 0);
        let gate = gates
            .get(conversation_id)
            .and_then(Weak::upgrade)
            .unwrap_or_default();
        gates.insert(conversation_id.to_string(), Arc::downgrade(&gate));
        Ok(gate)
    }
    fn prune_idle(&self, app: &AppHandle) {
        let Ok(mut running) = self.running.lock() else {
            return;
        };
        let mut idle: Vec<_> = running
            .iter()
            .filter(|(_, process)| !process.busy)
            .map(|(id, process)| (id.clone(), process.last_used))
            .collect();
        idle.sort_by_key(|(_, time)| *time);
        // Bound memory/browser retention across many conversations; active work is never evicted.
        let count = idle.len().saturating_sub(3);
        let released: Vec<_> = idle
            .into_iter()
            .take(count)
            .filter_map(|(id, _)| running.remove(&id).map(|process| (id, process.session)))
            .collect();
        drop(running);
        for (id, session) in released {
            session_notice(app, &id, "idle-limit");
            session.request_close();
        }
    }
    pub fn release(&self, conversation_id: &str) {
        let Ok(mut retired) = self.retired.lock() else {
            return;
        };
        retired.insert(conversation_id.to_string());
        if let Ok(mut running) = self.running.lock() {
            if let Some(process) = running.remove(conversation_id) {
                process.session.terminate();
            }
        }
    }
    pub fn shutdown(&self) {
        let sessions = self
            .running
            .lock()
            .map(|mut running| {
                running
                    .drain()
                    .map(|(_, process)| process.session)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        // EOF lets MCP servers close their browsers cleanly. Give all sessions
        // the same bounded grace period, then terminate only remaining trees.
        for session in &sessions {
            session.request_close();
        }
        tauri::async_runtime::block_on(async {
            let _ = timeout(Duration::from_secs(4), async {
                while sessions.iter().any(|session| session.is_alive()) {
                    sleep(Duration::from_millis(25)).await;
                }
            })
            .await;
        });
        for session in sessions {
            session.terminate();
        }
    }
}

fn save_background_notice(app: &AppHandle, conversation_id: &str, task: &Value) {
    let Some(status @ ("completed" | "failed" | "stopped")) = task["status"].as_str() else {
        return;
    };
    let summary = task["summary"]
        .as_str()
        .map(diagnostics::redact_line)
        .unwrap_or_default();
    let content = format!("claude-desk:background-task:{status}:{summary}");
    persist_notice(app, conversation_id, "background_notice", content);
}

// Persist first so a notice for an inactive conversation survives reloads.
fn session_notice(app: &AppHandle, conversation_id: &str, reason: &str) {
    persist_notice(
        app,
        conversation_id,
        "session_notice",
        format!("claude-desk:mcp-session:{reason}"),
    );
}

fn persist_notice(app: &AppHandle, conversation_id: &str, event: &str, content: String) {
    persist_conversation_event(app, conversation_id, event, "system", content);
}

fn persist_conversation_event(
    app: &AppHandle,
    conversation_id: &str,
    event: &str,
    role: &str,
    content: String,
) {
    if let Ok(message) = data::save_message(
        app.clone(),
        conversation_id.into(),
        role.into(),
        content,
        None,
    ) {
        emit(
            app,
            conversation_id,
            "",
            event,
            serde_json::to_value(message).unwrap_or_default(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::{
        control_request_disposition, permission_request, permission_response, question_response,
        ControlRequestDisposition, PendingPermission, PermissionDecision,
    };
    use serde_json::json;
    use std::collections::HashMap;

    #[tokio::test]
    async fn serializes_duplicate_launches_without_blocking_other_conversations() {
        let state = super::ClaudeProcesses::default();
        let first = state.dispatch_lock("first").unwrap();
        let repeated = state.dispatch_lock("first").unwrap();
        let other = state.dispatch_lock("other").unwrap();
        let _held = first.lock().await;
        assert!(repeated.try_lock().is_err());
        assert!(other.try_lock().is_ok());
    }

    #[test]
    fn reuse_key_tracks_connection_settings_but_ignores_turns_and_cli_counters() {
        let root =
            std::env::temp_dir().join(format!("claude-session-key-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join(".claude")).unwrap();
        let mut request: super::ClaudeRequest = serde_json::from_value(json!({
            "conversationId":"conversation", "sessionId":"session", "projectPath":root.to_string_lossy(),
            "prompt":"first", "resume":false
        })).unwrap();
        let config = root.join(".claude");
        let global = root.join(".claude.json");
        std::fs::write(&global, r#"{"mcpServers":{},"numStartups":1}"#).unwrap();
        let original = super::session_key(&request, &config);
        request.prompt = "second".into();
        request.resume = true;
        std::fs::write(&global, r#"{"mcpServers":{},"numStartups":2}"#).unwrap();
        assert_eq!(original, super::session_key(&request, &config));
        std::fs::write(
            root.join(".mcp.json"),
            r#"{"mcpServers":{"browser":{"command":"node"}}}"#,
        )
        .unwrap();
        assert_ne!(original, super::session_key(&request, &config));
        let configured = super::session_key(&request, &config);
        request.permission_mode = Some("plan".into());
        assert_ne!(configured, super::session_key(&request, &config));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn extracts_tool_permission_requests_for_the_product_ui() {
        let payload = json!({
            "type": "control_request",
            "request_id": "permission-1",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "mcp__github__create_issue",
                "display_name": "Create issue",
                "input": { "title": "Bug" },
                "description": "Create an issue",
                "tool_use_id": "tool-1"
            }
        });
        let (request_id, pending, event) = permission_request(&payload).unwrap();

        assert_eq!(request_id, "permission-1");
        assert_eq!(pending.input, json!({ "title": "Bug" }));
        assert_eq!(pending.tool_name, "mcp__github__create_issue");
        assert_eq!(event["toolName"], "mcp__github__create_issue");
        assert_eq!(event["requestId"], "permission-1");
    }

    #[test]
    fn preserves_questions_while_auto_approving_full_access_tools() {
        let question = PendingPermission {
            tool_name: "AskUserQuestion".into(),
            suppress_persistence: false,
            manual_approval: false,
            input: json!({}),
        };
        let command = PendingPermission {
            tool_name: "Bash".into(),
            suppress_persistence: false,
            manual_approval: false,
            input: json!({}),
        };
        assert_eq!(
            control_request_disposition(&question, true),
            ControlRequestDisposition::Question
        );
        assert_eq!(
            control_request_disposition(&command, true),
            ControlRequestDisposition::AutoApprove
        );
        assert_eq!(
            control_request_disposition(&command, false),
            ControlRequestDisposition::Prompt
        );
    }

    #[test]
    fn respects_new_claude_manual_only_and_no_persistence_flags() {
        let (id, pending, event) = permission_request(&json!({
            "type":"control_request", "request_id":"manual",
            "request": {"subtype":"can_use_tool", "tool_name":"mcp__test__read",
                "classifier_approvable":false, "suppress_always_allow_rule":true}
        }))
        .unwrap();
        assert_eq!(event["suppressPersistence"], true);
        assert_eq!(
            control_request_disposition(&pending, true),
            ControlRequestDisposition::Prompt
        );
        assert!(permission_response(&id, &pending, PermissionDecision::AllowProjectTool).is_err());
        assert!(permission_response(&id, &pending, PermissionDecision::AllowOnce).is_ok());
    }

    #[test]
    fn builds_allow_and_deny_control_responses() {
        let (_, permission, _) = permission_request(&json!({
            "type": "control_request",
            "request_id": "permission-1",
            "request": { "subtype": "can_use_tool", "input": { "path": "README.md" } }
        }))
        .unwrap();

        let allow = permission_response("permission-1", &permission, PermissionDecision::AllowOnce)
            .unwrap();
        assert_eq!(allow["response"]["response"]["behavior"], "allow");
        assert_eq!(
            allow["response"]["response"]["updatedInput"]["path"],
            "README.md"
        );
        let deny =
            permission_response("permission-1", &permission, PermissionDecision::Deny).unwrap();
        assert_eq!(deny["response"]["response"]["behavior"], "deny");
        assert_eq!(deny["response"]["response"]["interrupt"], false);
    }

    #[test]
    fn builds_structured_question_answers_and_cancellation() {
        let (_, request, _) = permission_request(&json!({
            "type": "control_request",
            "request_id": "question-1",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "AskUserQuestion",
                "input": {
                    "questions": [{
                        "question": "Which framework?",
                        "header": "Framework",
                        "options": [
                            { "label": "Vue", "description": "Use Vue" },
                            { "label": "React", "description": "Use React" }
                        ],
                        "multiSelect": false
                    }]
                }
            }
        }))
        .unwrap();
        let answers = HashMap::from([("Which framework?".into(), "Vue".into())]);
        let answered = question_response("question-1", &request, answers, false).unwrap();
        assert_eq!(
            answered["response"]["response"]["updatedInput"]["answers"]["Which framework?"],
            "Vue"
        );

        let cancelled = question_response("question-1", &request, HashMap::new(), true).unwrap();
        assert_eq!(cancelled["response"]["response"]["behavior"], "deny");
        assert_eq!(cancelled["response"]["response"]["interrupt"], false);
    }

    #[test]
    fn rejects_incomplete_structured_question_answers() {
        let request = PendingPermission {
            tool_name: "AskUserQuestion".into(),
            suppress_persistence: false,
            manual_approval: false,
            input: json!({ "questions": [{ "question": "Choose one" }] }),
        };
        assert!(question_response("question-1", &request, HashMap::new(), false).is_err());
    }

    #[test]
    fn scopes_persistent_mcp_permissions_without_frontend_rule_input() {
        let (_, permission, _) = permission_request(&json!({
            "type": "control_request",
            "request_id": "permission-1",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "mcp__github__create_issue",
                "input": { "title": "Bug" }
            }
        }))
        .unwrap();

        let project_tool = permission_response(
            "permission-1",
            &permission,
            PermissionDecision::AllowProjectTool,
        )
        .unwrap();
        let update = &project_tool["response"]["response"]["updatedPermissions"][0];
        assert_eq!(update["destination"], "localSettings");
        assert_eq!(update["rules"][0]["toolName"], "mcp__github__create_issue");

        let session_tool = permission_response(
            "permission-1",
            &permission,
            PermissionDecision::AllowSessionTool,
        )
        .unwrap();
        assert_eq!(
            session_tool["response"]["response"]["updatedPermissions"][0]["destination"],
            "session"
        );

        let project_server = permission_response(
            "permission-1",
            &permission,
            PermissionDecision::AllowProjectServer,
        )
        .unwrap();
        assert_eq!(
            project_server["response"]["response"]["updatedPermissions"][0]["rules"][0]["toolName"],
            "mcp__github__*"
        );

        let global_tool = permission_response(
            "permission-1",
            &permission,
            PermissionDecision::AllowUserTool,
        )
        .unwrap();
        assert_eq!(
            global_tool["response"]["response"]["updatedPermissions"][0]["destination"],
            "userSettings"
        );
    }

    #[test]
    fn refuses_to_persist_broad_non_mcp_rules() {
        let permission = PendingPermission {
            input: json!({ "command": "pnpm test" }),
            tool_name: "Bash".into(),
            suppress_persistence: false,
            manual_approval: false,
        };
        assert!(permission_response(
            "permission-1",
            &permission,
            PermissionDecision::AllowProjectTool,
        )
        .is_err());
    }

    #[test]
    fn deserializes_only_known_permission_decisions() {
        assert_eq!(
            serde_json::from_value::<PermissionDecision>(json!("allowProjectTool")).unwrap(),
            PermissionDecision::AllowProjectTool
        );
        assert!(serde_json::from_value::<PermissionDecision>(json!("allowEverything")).is_err());
    }

    #[test]
    fn ignores_unrelated_control_messages() {
        assert!(permission_request(&json!({
            "type": "control_request",
            "request_id": "interrupt-1",
            "request": { "subtype": "interrupt" }
        }))
        .is_none());
    }
}
