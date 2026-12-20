use crate::{desktop, network, platform, rpc, updates};
use hyper::body::Bytes;
use rquickjs::{
    class::{JsClass, Readable, Trace, Tracer},
    ArrayBuffer, CatchResultExt, Class, Constructor, Context, Ctx, Function, IntoJs, JsLifetime,
    Object, Runtime, TypedArray,
};
use serde_json::Value;
use std::{cell::RefCell, collections::HashMap, rc::Rc, sync::Arc, time::Duration};
use tauri::{AppHandle, Manager};
use tokio::sync::{mpsc, oneshot};
use tokio::time::{sleep_until, Instant};

type SerializedReply = Result<String, String>;

enum Message {
    Invoke(String, Value, oneshot::Sender<SerializedReply>),
    Complete(u32, Result<Payload, String>),
    Timer(u32),
    Event(&'static str, Value),
}

// Only the engine thread schedules and cancels timers. A handful of deadlines
// share one sleep, including request timeouts that are usually cancelled.
#[derive(Default)]
struct Timers(Vec<(Instant, u32)>);

impl Timers {
    fn set(&mut self, id: u32, delay: Option<u64>) {
        self.0.retain(|&(_, key)| key != id);
        if let Some(ms) = delay {
            self.0
                .push((Instant::now() + Duration::from_millis(ms), id));
        }
    }

    async fn receive(
        timers: &RefCell<Self>,
        rx: &mut mpsc::UnboundedReceiver<Message>,
    ) -> Option<Message> {
        let next = timers.borrow().0.iter().min().copied();
        let Some((deadline, id)) = next else {
            return rx.recv().await;
        };
        tokio::select! {
            message = rx.recv() => message,
            _ = sleep_until(deadline) => {
                timers.borrow_mut().set(id, None);
                Some(Message::Timer(id))
            }
        }
    }
}
#[derive(Clone)]
pub struct Engine(mpsc::UnboundedSender<Message>);
impl Engine {
    pub fn event(&self, name: &'static str, value: Value) {
        let _ = self.0.send(Message::Event(name, value));
    }
    pub async fn invoke(&self, channel: String, args: Value) -> SerializedReply {
        let (tx, rx) = oneshot::channel();
        self.0
            .send(Message::Invoke(channel, args, tx))
            .map_err(|_| "Engine unavailable")?;
        rx.await.map_err(|_| "Engine stopped")?
    }
    pub fn start(
        app: &AppHandle,
        profile: platform::Profile,
        runtime: tokio::runtime::Runtime,
    ) -> Result<(), String> {
        let (tx, rx) = mpsc::unbounded_channel();
        app.manage(Self(tx.clone()));
        let app = app.clone();
        std::thread::Builder::new()
            .name("presence".into())
            .stack_size(4 * 1024 * 1024)
            .spawn(move || {
                if let Err(error) = runtime.block_on(run(app.clone(), &profile, tx, rx)) {
                    profile.log("error", &error);
                    desktop::report_fatal(&error);
                    app.exit(1);
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

// Transport text directly and transfer ownership of binary response buffers.
// Checking an image's headers or length does not require a Base64 string.
enum Payload {
    Http(network::Reply),
    File(Vec<u8>),
    Data(Value),
}

impl<'js> IntoJs<'js> for Payload {
    fn into_js(self, ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Value<'js>> {
        match self {
            Self::File(bytes) => ArrayBuffer::from_source(ctx.clone(), bytes)?.into_js(ctx),
            Self::Data(Value::Null) => Ok(rquickjs::Value::new_null(ctx.clone())),
            Self::Data(Value::String(text)) => text.into_js(ctx),
            Self::Data(Value::Bool(value)) => value.into_js(ctx),
            Self::Data(value) => ctx.json_parse(value.to_string()),
            Self::Http(reply) => {
                let obj = Object::new(ctx.clone())?;
                obj.set("status", reply.status)?;
                let headers = Object::new(ctx.clone())?;
                headers.set("content-type", reply.mime.as_str())?;
                headers.set("content-length", reply.length)?;
                obj.set("headers", headers)?;
                if let Some(text) = reply.text() {
                    obj.set("text", text)?;
                } else {
                    let bytes = Vec::<u8>::from(reply.body);
                    obj.set("binary", ArrayBuffer::from_source(ctx.clone(), bytes)?)?;
                }
                Ok(obj.into_value())
            }
        }
    }
}

// An upload race uses the same immutable file for every multipart request.
// The JS handle owns one reference. Each in-flight request takes another.
struct Image(Bytes);

// SAFETY: Bytes owns its storage and holds no references to QuickJS.
unsafe impl<'js> JsLifetime<'js> for Image {
    type Changed<'to> = Self;
}
impl<'js> Trace<'js> for Image {
    fn trace<'a>(&self, _: Tracer<'a, 'js>) {}
}
impl<'js> JsClass<'js> for Image {
    const NAME: &'static str = "Image";
    type Mutable = Readable;
    fn constructor(_: &Ctx<'js>) -> rquickjs::Result<Option<Constructor<'js>>> {
        Ok(None)
    }
}

fn image<'js>(ctx: Ctx<'js>, data: TypedArray<'js, u8>) -> rquickjs::Result<Class<'js, Image>> {
    // SAFETY: copy synchronously before running JS again or yielding to Tokio.
    let bytes = unsafe { data.as_bytes() }
        .map(Bytes::copy_from_slice)
        .ok_or_else(|| rquickjs::Error::new_from_js("detached buffer", "Image"))?;
    Class::instance(ctx, Image(bytes))
}

fn share_images(files: Option<Vec<Class<Image>>>) -> Vec<Bytes> {
    files
        .unwrap_or_default()
        .into_iter()
        .map(|file| file.borrow().0.clone())
        .collect()
}

struct Services {
    app: AppHandle,
    web: reqwest::Client,
    local: crate::local::Local,
    rpc: rpc::Discord,
    updates: updates::Updater,
}
impl Services {
    async fn call(&self, op: &str, mut args: Value, images: Vec<Bytes>) -> Result<Payload, String> {
        let result = match op {
            "http" => {
                return network::fetch(&self.web, &self.local, &args, images)
                    .await
                    .map(Payload::Http)
            }
            "readBytes" => return platform::read_bytes(&args).await.map(Payload::File),
            "connect" | "disconnect" | "activity" => {
                let payload = args.get_mut(0).map(Value::take).unwrap_or_default();
                self.rpc.call(&self.app, op, payload).await
            }
            "checkUpdate" => self.updates.check(&self.web).await,
            "downloadUpdate" => self.updates.download(&self.app, &self.web).await,
            _ => platform::call(op, &args).await,
        };
        result.map(Payload::Data)
    }
}

// Keep all QuickJS values on this thread. Tokio tasks only exchange owned
// messages, so a slow HTTP request never blocks a privacy change or a timer.
async fn run(
    app: AppHandle,
    profile: &platform::Profile,
    tx: mpsc::UnboundedSender<Message>,
    mut rx: mpsc::UnboundedReceiver<Message>,
) -> Result<(), String> {
    let rt = Runtime::new().map_err(|e| e.to_string())?;
    rt.set_max_stack_size(2 * 1024 * 1024);
    let context = Context::full(&rt).map_err(|e| e.to_string())?;
    let services = Arc::new(Services {
        app: app.clone(),
        web: network::client()?,
        local: Default::default(),
        rpc: Default::default(),
        updates: updates::Updater::new(profile.installed),
    });
    let jobs = Rc::new(RefCell::new(HashMap::new()));
    let timers = Rc::new(RefCell::new(Timers::default()));
    let replies = Rc::new(RefCell::new(
        HashMap::<u32, oneshot::Sender<SerializedReply>>::new(),
    ));
    context
        .with(|ctx| -> rquickjs::Result<()> {
            let globals = ctx.globals();
            globals.set("nativeImage", Function::new(ctx.clone(), image)?)?;
            let deadlines = timers.clone();
            globals.set(
                "nativeTimer",
                Function::new(ctx.clone(), move |id: u32, delay: Option<u64>| {
                    deadlines.borrow_mut().set(id, delay);
                })?,
            )?;
            let platform = profile.clone();
            let sync_services = services.clone();
            globals.set(
                "nativeSync",
                Function::new(ctx.clone(), move |op: String, body: String| {
                    let args: Value = serde_json::from_str(&body).unwrap_or_default();
                    let result = match op.as_str() {
                        "installUpdate" => sync_services.updates.install(&app),
                        "menu" | "ready" | "availability" | "external" | "login" => {
                            desktop::call(&app, &op, &args, platform.installed)
                        }
                        _ => platform.call(&op, &args),
                    };
                    match result {
                        Ok(value) => Value::Array(vec![Value::Null, value]),
                        Err(e) => Value::Array(vec![Value::String(e), Value::Null]),
                    }
                    .to_string()
                })?,
            )?;
            let pending = jobs.clone();
            globals.set(
                "nativeStart",
                Function::new(
                    ctx.clone(),
                    move |id: u32, op: String, body: String, files: Option<Vec<Class<Image>>>| {
                        let images = share_images(files);
                        let svc = services.clone();
                        let sender = tx.clone();
                        let task = tokio::spawn(async move {
                            let result = match serde_json::from_str(&body) {
                                Ok(args) => svc.call(&op, args, images).await,
                                Err(_) => Err("Invalid native arguments".into()),
                            };
                            let _ = sender.send(Message::Complete(id, result));
                        });
                        pending.borrow_mut().insert(id, task);
                    },
                )?,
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
                        let _ = reply.send(if ok { Ok(body) } else { Err(body) });
                    }
                })?,
            )?;
            // SAFETY: only load immutable bytecode produced by build.rs with
            // the same locked rquickjs dependency. It lives for the entire process.
            let bytes = include_bytes!(concat!(env!("OUT_DIR"), "/engine.qjs"));
            let module = unsafe { rquickjs::Module::load(ctx, bytes) }?;
            module.eval()?.1.finish::<()>()
        })
        .map_err(|e| context.with(|c| format!("{}", Err::<(), _>(e).catch(&c).unwrap_err())))?;
    let mut sequence = 0u32;
    loop {
        context.with(|c| c.drain_jobs().map_err(|e| format!("{e:?}")))?;
        let Some(message) = Timers::receive(&timers, &mut rx).await else {
            break;
        };
        let collect = matches!(message, Message::Event("closed", _));
        context.with(|ctx| {
            let global = ctx.globals();
            let execute = || -> rquickjs::Result<()> {
                match message {
                    Message::Timer(id) => global.get::<_, Function>("fireTimer")?.call((id,)),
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
                            Err(e) => (Some(e), Payload::Data(Value::Null)),
                        };
                        global
                            .get::<_, Function>("complete")?
                            .call((id, error, body))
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn concurrent_uploads_share_a_snapshot_of_the_requested_slice() {
        let runtime = Runtime::new().unwrap();
        let context = Context::full(&runtime).unwrap();
        let uploads = context.with(|ctx| {
            let globals = ctx.globals();
            globals
                .set("nativeImage", Function::new(ctx.clone(), image).unwrap())
                .unwrap();
            globals
                .set("file", Payload::File(vec![7, 0, 255, 42, 8]))
                .unwrap();
            let handles = ctx
                .eval(
                    "const view = new Uint8Array(file, 1, 3);
                 const cover = nativeImage(view);
                 view.fill(0);
                 [cover, cover]",
                )
                .unwrap();
            share_images(handles)
        });
        drop(context);
        drop(runtime);
        assert_eq!(&uploads[0][..], &[0, 255, 42]);
        assert_eq!(uploads[0].as_ptr(), uploads[1].as_ptr());
    }

    #[tokio::test]
    async fn timers_cancel_replace_and_allow_intervening_messages() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let timers = RefCell::new(Timers::default());
        timers.borrow_mut().set(1, Some(0));
        timers.borrow_mut().set(1, None);
        timers.borrow_mut().set(2, Some(60_000));
        tx.send(Message::Event("shown", Value::Null)).unwrap();
        assert!(matches!(
            Timers::receive(&timers, &mut rx).await,
            Some(Message::Event("shown", _))
        ));
        timers.borrow_mut().set(2, Some(0));
        timers.borrow_mut().set(3, Some(0));
        for expected in [2, 3] {
            assert!(matches!(
                Timers::receive(&timers, &mut rx).await,
                Some(Message::Timer(id)) if id == expected
            ));
        }
        drop(tx);
        assert!(Timers::receive(&timers, &mut rx).await.is_none());
    }

    #[test]
    fn delivers_native_values_without_double_encoding() {
        let runtime = Runtime::new().unwrap();
        let context = Context::full(&runtime).unwrap();
        context.with(|ctx| {
            let echo: Function = ctx.eval("value => JSON.stringify(value)").unwrap();
            for value in [
                Value::Null,
                json!(true),
                json!("null"),
                json!({"data":["日本語",42]}),
            ] {
                let reply: String = echo.call((Payload::Data(value.clone()),)).unwrap();
                assert_eq!(serde_json::from_str::<Value>(&reply).unwrap(), value);
            }
        });
    }

    #[test]
    fn preserves_http_text_and_binary_bodies_in_quickjs() {
        let runtime = Runtime::new().unwrap();
        let context = Context::full(&runtime).unwrap();
        context.with(|ctx| {
            let echo: Function = ctx
                .eval(
                    "reply => {
                        if (reply.binary instanceof ArrayBuffer) {
                            reply.binary = new Uint8Array(reply.binary).toBase64()
                        }
                        return JSON.stringify(reply)
                    }",
                )
                .unwrap();
            let text = r#"{"title":"Música","path":"C:\\Videos"}"#;
            for (mime, bytes, field, expected) in [
                ("application/json", text.as_bytes(), "text", text),
                ("image/png", b"abc", "binary", "YWJj"),
                ("image/png", b"", "binary", ""),
                ("text/plain", &[0, 255], "binary", "AP8="),
            ] {
                let reply = network::Reply {
                    status: 200,
                    mime: mime.into(),
                    length: Some(bytes.len() as u64),
                    body: bytes.to_vec().into(),
                };
                let encoded: String = echo.call((Payload::Http(reply),)).unwrap();
                let result: Value = serde_json::from_str(&encoded).unwrap();
                assert_eq!(result["status"], 200);
                assert_eq!(result["headers"]["content-type"], mime);
                assert_eq!(result["headers"]["content-length"], bytes.len());
                assert_eq!(result[field], expected);
            }
        });
    }
}
