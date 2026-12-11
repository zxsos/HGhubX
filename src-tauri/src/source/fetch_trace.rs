//! Opt-in correlation for source calls and their browser reads. Never carries request data.

use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn next_id() -> u64 {
    NEXT_ID.fetch_add(1, Ordering::Relaxed)
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Call {
    id: u64,
    operation: &'static str,
    page_class: Option<&'static str>,
}

impl Call {
    pub(super) fn start(method: &str, input: &Value) -> Option<Self> {
        if !crate::playback_log::enabled() {
            return None;
        }
        let operation = match method {
            "home" => "home",
            "detail" => "detail",
            "playback" => "playback",
            _ => return None,
        };
        let page_class =
            (operation == "home").then(|| match input.get("page").and_then(Value::as_u64) {
                Some(1) => "first",
                Some(2..) => "later",
                _ => "unknown",
            });
        Some(Self {
            id: next_id(),
            operation,
            page_class,
        })
    }

    pub(super) fn new_read(self) -> Read {
        Read {
            call: self,
            id: next_id(),
            execution_id: None,
        }
    }

    fn fields(self, data: &mut Value) {
        data["call_id"] = self.id.into();
        data["operation"] = self.operation.into();
        if let Some(page_class) = self.page_class {
            data["page_class"] = page_class.into();
        }
    }

    pub(super) fn finish(self, started: Instant, result: &Result<Value, String>) {
        let mut data = json!({
            "elapsed_ms": started.elapsed().as_millis() as u64,
            "outcome": outcome(result),
        });
        if self.operation == "home" {
            if let Some(items) = result
                .as_ref()
                .ok()
                .and_then(|v| v.get("items"))
                .and_then(Value::as_array)
            {
                data["item_count"] = items.len().into();
            }
        }
        self.fields(&mut data);
        crate::playback_log::record("bfetch.source_call_done", data);
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Read {
    call: Call,
    id: u64,
    execution_id: Option<u64>,
}

impl Read {
    pub(super) fn begin_execution(mut self) -> Self {
        self.execution_id = Some(next_id());
        self
    }

    pub(super) fn id(self) -> u64 {
        self.id
    }
}

pub(super) fn record(read: Option<Read>, event: &str, mut data: Value) {
    if let Some(read) = read {
        read.call.fields(&mut data);
        data["fetch_id"] = read.id.into();
        if let Some(execution_id) = read.execution_id {
            data["execution_id"] = execution_id.into();
        }
    }
    crate::playback_log::record(event, data);
}

pub(super) fn outcome<T>(result: &Result<T, String>) -> &'static str {
    match result {
        Ok(_) => "ok",
        Err(err) if err == "error.sourceBrowserFetchNeedsVerification" => "site_access",
        Err(err)
            if matches!(
                err.as_str(),
                "SRC_CANCELLED" | "error.sourceBrowserFetchCancelled"
            ) =>
        {
            "cancelled"
        }
        Err(err)
            if matches!(
                err.as_str(),
                "NET_TIMEOUT" | "SRC_TIMEOUT" | "error.sourceBrowserFetchTimeout"
            ) =>
        {
            "timeout"
        }
        Err(_) => "error",
    }
}
