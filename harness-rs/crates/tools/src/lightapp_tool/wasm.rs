//! Stateless numeric kernels. No WASI, host imports, start functions or shared
//! memory. Both the module and its resources are discarded after each call.
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::Value;
use wasmi::{
    Config, EnforcedLimits, Engine, Func, Linker, Module, Store, StoreLimits, StoreLimitsBuilder,
    Val, ValType,
};
use worldbase_protocol::types::LightAppWasm;

const MAX_BYTES: usize = 128 * 1024;
const MAX_SAFE_INT: u64 = (1u64 << 53) - 1;

pub(super) fn prepare(spec: &LightAppWasm) -> Result<(Store<StoreLimits>, Func)> {
    ensure!(
        spec.args.len() <= 16
            && spec.args.iter().all(|key| (1..=128).contains(&key.len()))
            && (1..=128).contains(&spec.export.len()),
        "invalid Wasm export or argument list (max 16)"
    );
    ensure!(
        spec.base64.len() <= MAX_BYTES.div_ceil(3) * 4,
        "Wasm exceeds 128 KiB"
    );
    let bytes = STANDARD.decode(&spec.base64)?;
    ensure!(bytes.len() <= MAX_BYTES, "Wasm exceeds 128 KiB");
    let mut config = Config::default();
    config
        .enforced_limits(EnforcedLimits::strict())
        .allow_start_fn(false)
        .ignore_custom_sections(true)
        .consume_fuel(true)
        .set_max_recursion_depth(256)
        .set_max_stack_height(512 * 1024);
    let engine = Engine::new(&config);
    let module = Module::new(&engine, bytes)?;
    ensure!(
        module.imports().next().is_none(),
        "Wasm imports are forbidden"
    );
    let limits = StoreLimitsBuilder::new()
        .instances(1)
        .memories(1)
        .memory_size(4 * 1024 * 1024)
        .tables(1)
        .table_elements(2048)
        .trap_on_grow_failure(true)
        .build();
    let mut store = Store::new(&engine, limits);
    store.limiter(|limits| limits);
    store.set_fuel(2_000_000)?;
    let instance = Linker::new(&engine).instantiate_and_start(&mut store, &module)?;
    let func = instance
        .get_func(&store, &spec.export)
        .context("unknown Wasm function export")?;
    let ty = func.ty(&store);
    ensure!(
        ty.params().len() == spec.args.len()
            && ty.results().len() == 1
            && ty
                .params()
                .iter()
                .chain(ty.results())
                .all(|t| matches!(t, ValType::I32 | ValType::I64 | ValType::F32 | ValType::F64)),
        "Wasm function must match args and return one number"
    );
    Ok((store, func))
}

pub(super) fn run(spec: &LightAppWasm, input: &Value) -> Result<Value> {
    let (mut store, func) = prepare(spec)?;
    let ty = func.ty(&store);
    let mut args = Vec::with_capacity(spec.args.len());
    for (name, param) in spec.args.iter().zip(ty.params()) {
        let value = &input[name];
        let number = value
            .as_f64()
            .with_context(|| format!("expected numeric input.{name}"))?;
        let arg = match param {
            ValType::I32 => Val::I32(i32::try_from(value.as_i64().context("expected i32")?)?),
            ValType::I64 => {
                let n = value.as_i64().context("expected i64")?;
                ensure!(n.unsigned_abs() <= MAX_SAFE_INT, "unsafe integer input");
                Val::I64(n)
            }
            ValType::F32 if (number as f32).is_finite() => Val::F32((number as f32).into()),
            ValType::F64 => Val::F64(number.into()),
            _ => bail!("invalid Wasm input: {name}"),
        };
        args.push(arg);
    }
    let mut out = [Val::default_for_ty(ty.results()[0])];
    func.call(&mut store, &args, &mut out)?;
    let result = match out[0] {
        Val::I32(n) => Value::from(n),
        Val::I64(n) if n.unsigned_abs() <= MAX_SAFE_INT => Value::from(n),
        Val::F32(n) if f32::from(n).is_finite() => Value::from(f32::from(n)),
        Val::F64(n) if f64::from(n).is_finite() => Value::from(f64::from(n)),
        _ => bail!("Wasm result is not a safe JSON number"),
    };
    Ok(result)
}
