//! The wasm side of plugins: fetching a repository, running a command through one.
//!
//! The JavaScript half is `assets/js/plugins.js`, reached the way the engine bridge is:
//! through one global, waited for rather than assumed, so the order of a module script
//! against the Trunk glue is a non-event.
//!
//! Deliberately thin. Fetching text and importing a module are the browser's job, and
//! what the text means is this crate's job: [`super::Registry`] parses and validates the
//! manifest, so nothing a repository says is taken on trust.

#![cfg(target_arch = "wasm32")]

use js_sys::{Object, Promise, Reflect};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

use crate::hledger::bridge;

const GLOBAL: &str = "hledgerPlugins";

fn plugins_if_ready() -> Option<JsValue> {
    let window = web_sys::window()?;
    let plugins = Reflect::get(window.as_ref(), &JsValue::from_str(GLOBAL)).ok()?;
    if plugins.is_undefined() || plugins.is_null() {
        None
    } else {
        Some(plugins)
    }
}

async fn plugins() -> Result<JsValue, String> {
    if let Some(plugins) = plugins_if_ready() {
        return Ok(plugins);
    }
    // The script is a module, so it runs after the document and concurrently with the
    // wasm glue: being early is normal, being missing is not.
    for _ in 0..200 {
        bridge::delay(25).await;
        if let Some(plugins) = plugins_if_ready() {
            return Ok(plugins);
        }
    }
    Err(format!(
        "window.{GLOBAL} did not appear; is /js/plugins.js loading?"
    ))
}

async fn call(name: &str, arguments: &[JsValue]) -> Result<JsValue, String> {
    let plugins = plugins().await?;
    let function = Reflect::get(&plugins, &JsValue::from_str(name))
        .ok()
        .filter(|value| value.is_function())
        .ok_or_else(|| format!("the plugin loader has no {name}()"))?;
    let function: &js_sys::Function = function.unchecked_ref();
    let result = function
        .apply(&plugins, &js_sys::Array::from_iter(arguments.iter().cloned()))
        .map_err(|error| describe(&error))?;
    JsFuture::from(Promise::resolve(&result))
        .await
        .map_err(|error| describe(&error))
}

fn field(result: &JsValue, name: &str) -> Option<String> {
    Reflect::get(result, &JsValue::from_str(name))
        .ok()
        .and_then(|value| value.as_string())
}

fn describe(error: &JsValue) -> String {
    error
        .as_string()
        .or_else(|| {
            Reflect::get(error, &JsValue::from_str("message"))
                .ok()
                .and_then(|message| message.as_string())
        })
        .unwrap_or_else(|| "the plugin loader failed".to_string())
}

/// The manifest of a repository that is part of the app, which runs from where it is.
/// The text is returned, not trusted: the caller parses it.
pub async fn fetch(url: &str) -> Result<String, String> {
    let result = call("fetchManifest", &[JsValue::from_str(url)]).await?;
    match field(&result, "text") {
        Some(text) => Ok(text),
        None => Err(field(&result, "error").unwrap_or_else(|| format!("could not fetch {url}"))),
    }
}

/// A repository as it is now, fetched but not kept and not run.
pub struct Look {
    pub text: String,
    /// Whether there was a copy to compare with.
    pub known: bool,
    /// The files that differ from that copy.
    pub changed: Vec<String>,
}

pub async fn look(url: &str) -> Result<Look, String> {
    let result = call("look", &[JsValue::from_str(url)]).await?;
    let Some(text) = field(&result, "text") else {
        return Err(field(&result, "error").unwrap_or_else(|| format!("could not fetch {url}")));
    };
    let get = |name: &str| Reflect::get(&result, &JsValue::from_str(name)).ok();
    Ok(Look {
        text,
        known: get("known").is_some_and(|known| known.is_truthy()),
        changed: get("changed")
            .filter(js_sys::Array::is_array)
            .map(|names| {
                js_sys::Array::from(&names)
                    .iter()
                    .filter_map(|name| name.as_string())
                    .collect()
            })
            .unwrap_or_default(),
    })
}

/// Make what [`look`] fetched the copy this repository runs from.
pub async fn keep(url: &str) -> Result<(), String> {
    let result = call("keep", &[JsValue::from_str(url)]).await?;
    field(&result, "error").map_or(Ok(()), Err)
}

/// The manifest of the copy taken earlier, if there is one.
pub async fn kept(url: &str) -> Result<Option<String>, String> {
    Ok(field(&call("kept", &[JsValue::from_str(url)]).await?, "text"))
}

pub async fn forget(url: &str) {
    let _ = call("forget", &[JsValue::from_str(url)]).await;
}

pub async fn prune() {
    let _ = call("prune", &[]).await;
}

/// Tell every plugin that listens that something changed: `files` or `theme`.
pub fn emit(event: &str) {
    send("emit", &[JsValue::from_str(event)]);
}

/// Give the prompt back from a plugin that is still running.
pub fn stop() {
    send("stop", &[]);
}

/// Call the loader if it is there. Before it is, no plugin has run, so nothing is listening.
fn send(name: &str, arguments: &[JsValue]) {
    let Some(plugins) = plugins_if_ready() else {
        return;
    };
    let function = Reflect::get(&plugins, &JsValue::from_str(name))
        .ok()
        .and_then(|value| value.dyn_into::<js_sys::Function>().ok());
    if let Some(function) = function {
        let _ = function.apply(&plugins, &js_sys::Array::from_iter(arguments.iter().cloned()));
    }
}

/// Run a plugin command, handing the plugin the app's own API as `host`.
///
/// Everything about which module implements which word was settled when the repository
/// was installed, so this only has to find it and call it.
pub async fn run(
    manifest: &str,
    module: &str,
    name: &str,
    arguments: &str,
    host: &JsValue,
) -> Result<(), String> {
    let result = call(
        "run",
        &[
            JsValue::from_str(manifest),
            JsValue::from_str(module),
            JsValue::from_str(name),
            JsValue::from_str(arguments),
            host.clone(),
        ],
    )
    .await?;
    match field(&result, "error") {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

pub fn empty_object() -> Object {
    Object::new()
}
