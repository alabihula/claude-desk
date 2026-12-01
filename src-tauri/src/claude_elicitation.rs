use serde_json::{json, Value};

pub fn safe_url(raw: &str) -> Option<tauri::Url> {
    let url = tauri::Url::parse(raw).ok()?;
    (url.scheme() == "https"
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

fn valid_value(schema: &Value, value: &Value) -> bool {
    if let Some(choices) = schema["enum"].as_array() {
        if !choices.contains(value) {
            return false;
        }
    }
    if let Some(choices) = schema["oneOf"]
        .as_array()
        .or_else(|| schema["anyOf"].as_array())
    {
        if !choices
            .iter()
            .any(|choice| choice.get("const") == Some(value))
        {
            return false;
        }
    }
    match schema["type"].as_str() {
        Some("array") => value.as_array().is_some_and(|items| {
            let length = items.len() as u64;
            let item_schema = &schema["items"];
            let has_choices = ["enum", "anyOf"]
                .iter()
                .any(|key| item_schema[key].is_array());
            has_choices
                && length >= schema["minItems"].as_u64().unwrap_or(0)
                && length <= schema["maxItems"].as_u64().unwrap_or(64).min(64)
                && items.iter().enumerate().all(|(index, item)| {
                    item.is_string()
                        && !items[..index].contains(item)
                        && (item_schema["enum"]
                            .as_array()
                            .is_some_and(|choices| choices.contains(item))
                            || item_schema["anyOf"].as_array().is_some_and(|choices| {
                                choices
                                    .iter()
                                    .any(|choice| choice.get("const") == Some(item))
                            }))
                })
        }),
        Some("string") => value.as_str().is_some_and(|text| {
            let length = text.chars().count() as u64;
            length <= schema["maxLength"].as_u64().unwrap_or(4096).min(4096)
                && length >= schema["minLength"].as_u64().unwrap_or(0)
        }),
        Some("boolean") => value.is_boolean(),
        Some("number" | "integer") => value.as_f64().is_some_and(|number| {
            (schema["type"] != "integer" || number.fract() == 0.0)
                && schema["minimum"].as_f64().is_none_or(|min| number >= min)
                && schema["maximum"].as_f64().is_none_or(|max| number <= max)
        }),
        _ => false,
    }
}

pub fn response(id: &str, request: &Value, action: &str, content: Value) -> Result<Value, String> {
    let result = match action {
        "accept" if request["mode"] == "url" => {
            request["url"]
                .as_str()
                .and_then(safe_url)
                .ok_or("Invalid MCP link")?;
            json!({"action": action})
        }
        "accept" if request["mode"].as_str().is_none_or(|mode| mode == "form") => {
            let schema = &request["requested_schema"];
            let properties = schema["properties"].as_object().ok_or("Invalid MCP form")?;
            let values = content.as_object().ok_or("Invalid MCP form answer")?;
            if schema["required"].as_array().is_some_and(|required| {
                required
                    .iter()
                    .any(|key| key.as_str().is_none_or(|key| !values.contains_key(key)))
            }) || values.iter().any(|(key, value)| {
                properties
                    .get(key)
                    .is_none_or(|field| !valid_value(field, value))
            }) {
                return Err("The MCP form answer does not match the requested fields".into());
            }
            json!({"action": action, "content": content})
        }
        "decline" | "cancel" => json!({"action": action}),
        _ => return Err("Invalid MCP form decision".into()),
    };
    Ok(
        json!({"type":"control_response", "response":{"subtype":"success", "request_id":id, "response":result}}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn checks_form_values_and_rejects_unsafe_links() {
        let form = json!({"requested_schema":{"type":"object","required":["size"],"properties":{"size":{"type":"integer","minimum":1}}}});
        assert!(response("1", &form, "accept", json!({"size":2})).is_ok());
        for invalid in [
            json!({}),
            json!({"size":2.5}),
            json!({"size":0}),
            json!({"size":2,"extra":true}),
        ] {
            assert!(response("1", &form, "accept", invalid).is_err());
        }
        for url in ["javascript:alert(1)", "https://name:password@example.com/"] {
            assert!(safe_url(url).is_none());
        }
        assert!(safe_url("https://example.com/").is_some());
    }
}
