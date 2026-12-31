//! Common last step before an interactive tool request is shown to a person.
//! Specialized evidence wins. Never reinterpret a failed file check, system
//! consent, or an unbound project as a generic tool authorization.
use super::{
    computer_action_summary, desktop_management_summary, desktop_read_actions, files, local_mode,
    plugin_action_summary, provider_config_summary, AskPolicy, AuthMode, ExecutionScope, Hub,
    MAX_REVIEW_BYTES,
};
use serde_json::{json, Value};

pub(super) fn proposal(
    hub: &Hub,
    stream: &str,
    tool: &str,
    args: &Value,
    policy: &AskPolicy,
    scope: Option<&ExecutionScope>,
) -> Option<Value> {
    let scope = scope?;
    if !matches!(
        policy,
        AskPolicy::Standard
            | AskPolicy::ManualReview
            | AskPolicy::McpSkill(_)
            | AskPolicy::WorkspaceRemoval(..)
            | AskPolicy::Dependencies(_)
    ) || scope.scheduled.is_some()
        || scope.require_confirmation
        || !matches!(
            local_mode(hub, stream),
            Some(AuthMode::Review | AuthMode::Strict)
        )
    {
        return None;
    }
    // Do not give tools a way to assert their own scope, effects or
    // inspection proofs. The parameters always remain inside an envelope.
    let host_tool = hub
        .runs
        .lock()
        .unwrap()
        .get(stream)
        .is_some_and(|run| run.context.custom_tools.iter().any(|t| t.name == tool));
    if !host_tool && tool == "run_shell_command" && !matches!(policy, AskPolicy::Dependencies(_)) {
        let root = scope.review_root.as_deref()?;
        let cwd = scope.local_cwd.as_deref()?;
        let command = args["command"].as_str()?;
        if super::launches_local_worker(tool, args)
            || args.to_string().len() > MAX_REVIEW_BYTES
            || super::boundary::shell_cwd(hub, stream, args, root).as_deref() != Some(cwd)
        {
            return None;
        }
        let mut request = args.clone();
        request["workspace_root"] = json!(root);
        request["resolvedCwd"] = json!(cwd);
        if matches!(policy, AskPolicy::WorkspaceRemoval(..)) {
            request["executionAccess"] = json!("workspace");
            request["workspaceRemoval"] = json!(true);
        } else {
            // An unclassified read may be reviewed, but the answer can
            // grant only the existing offline read-only executor.
            request["offlineReadOnlyShell"] = json!(true);
        }
        if super::local::credential_keyword(command, cwd) {
            request["credentialKeyword"] = json!(true);
        }
        if matches!(policy, AskPolicy::McpSkill(_)) {
            request["remoteSkillContext"] = json!(true);
        }
        return Some(request);
    }
    if !host_tool
        && (files::supports(tool) || matches!(tool, "local_read_file" | "execute_command"))
    {
        return None;
    }
    let parameters = parameters(tool, args)?;
    let mut evidence = json!({
        "toolReview": true,
        "parameters": parameters,
        "hostTool": host_tool,
        "capabilityRisk": scope.review_risk,
        "workspaceRoot": scope.review_root,
        "remoteSkillContext": matches!(policy, AskPolicy::McpSkill(_)),
    });
    if let AskPolicy::Dependencies(summary) = &policy {
        evidence["dependencyAccess"] = json!(summary);
    }
    Some(evidence)
}

fn parameters(tool: &str, args: &Value) -> Option<Value> {
    // Never reuse the truncated UI summary as if it were a complete request.
    // Privileged tools have presentation-safe projections of their own.
    let mut limit = [0; MAX_REVIEW_BYTES];
    serde_json::to_writer(&mut limit.as_mut_slice(), args).ok()?;
    let params = match tool {
        "computer_action" => computer_action_summary(args),
        "computer_observe" => json!({"effect":"share desktop screenshot with the chat model"}),
        "manage_providers" => provider_config_summary(args),
        "manage_plugins" => plugin_action_summary(args),
        name if desktop_read_actions(name).is_some() => desktop_management_summary(name, args),
        _ => args.clone(),
    };
    Some(params)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evidence_is_complete_or_explicitly_projected() {
        let args = json!({"target":"example","toolReview":false,"executionAccess":"local"});
        assert_eq!(parameters("new_tool", &args), Some(args));
        assert!(parameters("new_tool", &json!({"a":"x".repeat(MAX_REVIEW_BYTES)})).is_none());
        let typed = parameters(
            "computer_action",
            &json!({"action":"type","text":"private"}),
        )
        .unwrap();
        assert_eq!(typed, json!({"action":"type","character_count":7}));
    }
}
