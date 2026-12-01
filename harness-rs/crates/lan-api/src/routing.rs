//! Express's path matching, on the raw path: fixed segments that ignore case, an optional
//! trailing slash, one non-empty segment per parameter, a wildcard for the rest, and percent
//! decoding only after the shape has matched.

use axum::http::{Method, StatusCode};
use axum::response::Response;

use crate::{qs, respond};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Seg {
    /// A fixed segment, matched without regard to case.
    Fixed(&'static str),
    /// `:name`: one non-empty segment.
    Param,
    /// `:name?`: like `Param`, but it may be missing.
    Optional,
    /// `*`: everything from here to the end, slashes included.
    Wildcard,
}

/// The still-encoded captures of `pattern` in `path`, or `None` when the path has another shape.
pub(crate) fn match_path<'a>(path: &'a str, pattern: &[Seg]) -> Option<Vec<&'a str>> {
    // Strict routing is off, so one trailing slash never matters for the match itself.
    // One only: a path that ends with two keeps the second, as the pattern's optional
    // slash did not reach it.
    let trimmed = match path.strip_suffix('/') {
        Some(trimmed) if trimmed.len() > 1 && !trimmed.ends_with('/') => trimmed,
        _ => path,
    };
    let trailing = trimmed.len() != path.len();
    let mut rest = trimmed.strip_prefix('/')?;
    let mut captures = Vec::new();

    for (index, segment) in pattern.iter().enumerate() {
        // `*` is `(.*)` in the TypeScript server's patterns: anything after its slash,
        // nothing included, and it keeps the trailing slash the match ignored.
        if *segment == Seg::Wildcard {
            // Its own slash must be there: `/files` is not `/files/*`.
            if rest.is_empty() && !trailing {
                return None;
            }
            let captured = &path[path.len() - rest.len() - usize::from(trailing)..];
            // When the wildcard matched nothing at all, that slash was the pattern's own
            // optional one: its `(.*)` had nothing to take.
            captures.push(if captured == "/" { "" } else { captured });
            return Some(captures);
        }
        if rest.is_empty() {
            return match segment {
                Seg::Optional if index == pattern.len() - 1 => Some(captures),
                _ => None,
            };
        }

        let end = rest.find('/').unwrap_or(rest.len());
        let part = &rest[..end];
        match segment {
            Seg::Fixed(text) if part.eq_ignore_ascii_case(text) => {}
            Seg::Param | Seg::Optional if !part.is_empty() => captures.push(part),
            _ => return None,
        }

        rest = if end < rest.len() {
            &rest[end + 1..]
        } else {
            ""
        };
    }

    if rest.is_empty() {
        Some(captures)
    } else {
        None
    }
}

/// The still-encoded captures of `pattern` at the start of `path`, whatever follows
/// them: what `app.use(path, ...)` matches.
pub(crate) fn match_head<'a>(path: &'a str, pattern: &[Seg]) -> Option<Vec<&'a str>> {
    let trimmed = match path.strip_suffix('/') {
        Some(trimmed) if trimmed.len() > 1 => trimmed,
        _ => path,
    };
    let mut rest = trimmed.strip_prefix('/')?;
    let mut captures = Vec::new();

    for segment in pattern {
        if rest.is_empty() {
            return None;
        }
        let end = rest.find('/').unwrap_or(rest.len());
        match segment {
            Seg::Fixed(text) if rest[..end].eq_ignore_ascii_case(text) => {}
            Seg::Param | Seg::Optional if end > 0 => captures.push(&rest[..end]),
            _ => return None,
        }
        rest = if end < rest.len() {
            &rest[end + 1..]
        } else {
            ""
        };
    }
    Some(captures)
}

/// `app.use(prefix)`: the path is the prefix itself or goes on right after it with a `/`.
/// Returns what the mounted router was matched against, always starting with `/`: the
/// prefix's pattern ends in an optional slash, which took the first of two, so
/// `/api/projects//x` reached the router as `/x`.
pub(crate) fn under<'a>(path: &'a str, prefix: &str) -> Option<&'a str> {
    if !path.get(..prefix.len())?.eq_ignore_ascii_case(prefix) {
        return None;
    }
    let rest = &path[prefix.len()..];
    let rest = match rest.as_bytes().first() {
        None => "/",
        Some(b'/') => match rest.strip_prefix('/') {
            Some("") => "/",
            Some(after) if after.starts_with('/') => after,
            _ => rest,
        },
        // The prefix has to end at a `/` or at the end of the path.
        Some(_) => return None,
    };
    Some(rest)
}

/// Decodes the captures of a route that matched. The capture that could not be decoded is
/// returned instead, to go into [`bad_param`]: the page Express showed, whichever route it was.
pub(crate) fn decode_params<'a>(captures: &[&'a str]) -> Result<Vec<String>, &'a str> {
    captures
        .iter()
        .map(|capture| qs::decode_uri_component(capture).ok_or(*capture))
        .collect()
}

/// The page Express showed for a path parameter that did not decode.
pub(crate) fn bad_param(capture: &str) -> Response {
    respond::error_page(
        StatusCode::BAD_REQUEST,
        &format!("URIError: Failed to decode param '{capture}'"),
        true,
    )
}

/// Express hands a `HEAD` request to the `GET` handler of the same route.
pub(crate) fn allows(route: Method, actual: &Method) -> bool {
    *actual == route || (route == Method::GET && *actual == Method::HEAD)
}

/// One route, written as the TypeScript server wrote it: `route!(req, path, GET,
/// [Seg::Fixed("x"), Seg::Param], |params| handler(app, params))`.
///
/// `handler` takes the path's captures, decoded, and returns what answers: the future of
/// an async function, which the route awaits. When the path has the shape and the method
/// is allowed, the captures are decoded, handed to `handler`, and its answer is the
/// route's. A capture that does not decode answers with the 400 page instead, and a path
/// of another shape falls through to the next route.
///
/// The handler is one expression, the closure whole. Cut in two, its parameters bound here
/// and its body taken on its own, a body that `rustfmt` wraps in braces arrives where the
/// compiler sees nothing those braces are for, and warns. That is also why the handler
/// returns a future instead of awaiting it itself: a closure is not async.
macro_rules! route {
    ($req:expr, $path:expr, $method:ident, [$($segment:expr),* $(,)?], $handler:expr) => {
        if let Some(captures) = $crate::routing::match_path($path, &[$($segment),*]) {
            if $crate::routing::allows(axum::http::Method::$method, &$req.method) {
                match $crate::routing::decode_params(&captures) {
                    Ok(params) => {
                        let handler = $handler;
                        return Some(handler(params.as_slice()).await);
                    }
                    Err(capture) => return Some($crate::routing::bad_param(capture)),
                }
            }
        }
    };
}
pub(crate) use route;
