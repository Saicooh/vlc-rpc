use crate::{desktop, network, platform, rpc, updates, Outcome};
use rquickjs::{CatchResultExt, Context, Function, Runtime};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::HashMap,
    rc::Rc,
    sync::{mpsc, Arc},
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;

pub enum Message {
    Invoke(String, Value, oneshot::Sender<Outcome>),
    Complete(u32, Outcome),
    Event(&'static str, Value),
}
#[derive(Clone)]
pub struct Engine(mpsc::Sender<Message>);
impl Engine {
    pub fn event(&self, name: &'static str, value: Value) {
        let _ = self.0.send(Message::Event(name, value));
    }
    pub async fn invoke(&self, channel: String, args: Value) -> Outcome {
        let (tx, rx) = oneshot::channel();
        self.0
            .send(Message::Invoke(channel, args, tx))
            .map_err(|_| "Engine unavailable")?;
        rx.await.map_err(|_| "Engine stopped")?
    }
    pub fn start(app: &AppHandle, profile: platform::Profile) -> Result<(), String> {
        let (tx, rx) = mpsc::channel();
        app.manage(Self(tx.clone()));
        let app = app.clone();
        std::thread::Builder::new()
            .name("presence".into())
            .stack_size(4 * 1024 * 1024)
            .spawn(move || {
                if let Err(error) = run(app.clone(), &profile, tx, rx) {
                    profile.log("error", &error);
                    desktop::report_fatal(&error);
                    app.exit(1);
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[derive(Clone)]
struct Services {
    app: AppHandle,
    network: network::Network,
    rpc: Arc<rpc::Discord>,
    updates: Arc<updates::Updater>,
}
impl Services {
    async fn call(&self, op: &str, args: Value) -> Outcome {
        match op {
            "sleep" => {
                tokio::time::sleep(Duration::from_millis(args[0].as_u64().unwrap_or(0))).await;
                Ok(Value::Null)
            }
            "http" => self.network.fetch(&args).await,
            "connect" | "disconnect" | "activity" => self.rpc.call(&self.app, op, &args[0]).await,
            "checkUpdate" => self.updates.check().await,
            "downloadUpdate" => self.updates.download(&self.app).await,
            _ => platform::call(op, &args).await,
        }
    }
}

// Keep all QuickJS values on this thread. Tokio tasks only exchange owned
// messages, so a slow HTTP request never blocks a privacy change or a timer.
fn run(
    app: AppHandle,
    profile: &platform::Profile,
    tx: mpsc::Sender<Message>,
    rx: mpsc::Receiver<Message>,
) -> Result<(), String> {
    let rt = Runtime::new().map_err(|e| e.to_string())?;
    rt.set_max_stack_size(2 * 1024 * 1024);
    let context = Context::full(&rt).map_err(|e| e.to_string())?;
    let services = Services {
        app: app.clone(),
        network: network::Network::new()?,
        rpc: Default::default(),
        updates: Arc::new(updates::Updater::new(profile.installed)?),
    };
    let jobs = Rc::new(RefCell::new(HashMap::new()));
    let replies = Rc::new(RefCell::new(HashMap::<u32, oneshot::Sender<Outcome>>::new()));
    context
        .with(|ctx| -> rquickjs::Result<()> {
            let globals = ctx.globals();
            let platform = profile.clone();
            let updater = services.updates.clone();
            globals.set(
                "nativeSync",
                Function::new(ctx.clone(), move |op: String, body: String| {
                    let args: Value = serde_json::from_str(&body).unwrap_or_default();
                    let result = match op.as_str() {
                        "installUpdate" => updater.install(&app),
                        "menu" | "ready" | "availability" | "external" | "login" => {
                            desktop::call(&app, &op, &args, platform.installed)
                        }
                        _ => platform.call(&op, &args),
                    };
                    match result {
                        Ok(value) => json!([null, value]),
                        Err(e) => json!([e, null]),
                    }
                    .to_string()
                })?,
            )?;
            let pending = jobs.clone();
            globals.set(
                "nativeStart",
                Function::new(ctx.clone(), move |id: u32, op: String, body: String| {
                    let svc = services.clone();
                    let sender = tx.clone();
                    let task = tauri::async_runtime::spawn(async move {
                        let result = match serde_json::from_str(&body) {
                            Ok(args) => svc.call(&op, args).await,
                            Err(_) => Err("Invalid native arguments".into()),
                        };
                        let _ = sender.send(Message::Complete(id, result));
                    });
                    pending.borrow_mut().insert(id, task);
                })?,
            )?;
            let pending = jobs.clone();
            globals.set(
                "nativeCancel",
                Function::new(ctx.clone(), move |id: u32| {
                    if let Some(task) = pending.borrow_mut().remove(&id) {
                        task.abort()
                    }
                })?,
            )?;
            let waiting = replies.clone();
            globals.set(
                "nativeReply",
                Function::new(ctx.clone(), move |id: u32, ok: bool, body: String| {
                    if let Some(reply) = waiting.borrow_mut().remove(&id) {
                        let result = if ok {
                            serde_json::from_str(&body).map_err(|e| e.to_string())
                        } else {
                            Err(body)
                        };
                        let _ = reply.send(result);
                    }
                })?,
            )?;
            ctx.eval::<(), _>(include_str!("../../out/engine.js"))
        })
        .map_err(|e| context.with(|c| format!("{}", Err::<(), _>(e).catch(&c).unwrap_err())))?;
    let mut sequence = 0u32;
    loop {
        context.with(|c| c.drain_jobs().map_err(|e| format!("{e:?}")))?;
        let Ok(message) = rx.recv() else { break };
        let collect = matches!(message, Message::Event("closed", _));
        context.with(|ctx| {
            let global = ctx.globals();
            let execute = || -> rquickjs::Result<()> {
                match message {
                    Message::Invoke(channel, args, reply) => {
                        sequence = sequence.wrapping_add(1);
                        replies.borrow_mut().insert(sequence, reply);
                        global.get::<_, Function>("dispatch")?.call((
                            sequence,
                            channel,
                            args.to_string(),
                        ))
                    }
                    Message::Complete(id, result) => {
                        if jobs.borrow_mut().remove(&id).is_none() {
                            return Ok(());
                        }
                        let (error, body) = match result {
                            Ok(value) => (None, value),
                            Err(e) => (Some(e), Value::Null),
                        };
                        global
                            .get::<_, Function>("complete")?
                            .call((id, error, body.to_string()))
                    }
                    Message::Event(event, data) => global
                        .get::<_, Function>("notify")?
                        .call((event, data.to_string())),
                }
            };
            execute().catch(&ctx).map_err(|e| e.to_string())
        })?;
        if collect {
            rt.run_gc()
        }
    }
    Ok(())
}
