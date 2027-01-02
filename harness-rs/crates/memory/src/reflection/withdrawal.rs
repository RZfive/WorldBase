//! Narrow, local withdrawal for *inferred* preferences. A free-form
//! instruction, quote or change to a manually saved default must not erase
//! unrelated history, verified procedures or another project's observations.
use super::*;
use regex::Regex;
use std::sync::LazyLock;

fn parse(text: &str) -> Option<&'static [Axis]> {
    static COMMAND: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?ix)^(?:
        (?:请你?|帮我)?(?:忘掉|忘记|清除|清空|删除|撤销|取消)(?:这里|当前范围内|当前范围)?(?:的)?(?:
            (?:你)?(?:对我)?(?:推断|推测|猜测|推测出|推断出)的(?:我的)?(表达偏好|排版偏好|格式偏好|详略偏好|选择偏好|取舍偏好|修复经验|追问偏好|偏好)|
            (?:你)?对我(?:的)?(表达偏好|排版偏好|格式偏好|详略偏好|选择偏好|取舍偏好|追问偏好|偏好)的(?:推断|推测|猜测)
        )|
        (?:please\s+)?(?:forget|remove|clear)\s+(?:my\s+|the\s+)?inferred\s+(?:(layout|format|presentation|verbosity|trade[- ]?off|follow[- ]?up)\s+)?preferences?(?:\s+here)?
        )[。.！!]*$").unwrap()
    });
    let found = COMMAND.captures(text.trim())?;
    let facet = (1..=3)
        .find_map(|i| found.get(i))
        .map_or("", |m| m.as_str());
    Some(match facet.to_ascii_lowercase().as_str() {
        "排版偏好" | "格式偏好" | "layout" | "format" => &[Axis::Layout],
        "详略偏好" | "verbosity" => &[Axis::Depth],
        "表达偏好" | "presentation" => &[Axis::Layout, Axis::Depth, Axis::Order, Axis::Proof],
        "选择偏好" | "取舍偏好" | "trade-off" | "tradeoff" | "trade off" => {
            &[Axis::Tradeoff]
        }
        "修复经验" => &[Axis::Recovery],
        "追问偏好" | "follow-up" | "follow up" | "followup" => &[Axis::FollowUp],
        "" | "偏好" => &[
            Axis::Layout,
            Axis::Depth,
            Axis::Order,
            Axis::Proof,
            Axis::FollowUp,
            Axis::Tradeoff,
        ],
        _ => return None,
    })
}

pub fn is_reflection_withdrawal(text: &str) -> bool {
    parse(text).is_some()
}

impl Store {
    /// The runtime calls this only for an authorized, original user draft.
    /// A receipt never needs to expose the existence of another scope.
    pub fn withdraw_reflection(
        &self,
        ctx: &ChatRunContext,
        actor: Option<&str>,
        text: &str,
    ) -> Result<Option<bool>> {
        let (Some(axes), Some(scope)) = (parse(text), Scope::authorized(ctx, actor)) else {
            return Ok(None);
        };
        if !ctx.memory_mode.can_update() {
            return Ok(None);
        }
        let mut db = self.memory_conn.lock().unwrap();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if !tx.query_row(
            "SELECT update_memory FROM memory_preferences WHERE id=1",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            return Ok(None);
        }
        let mut removed = false;
        for &axis in axes {
            removed |= tx.execute(
                "DELETE FROM memory_reflections WHERE project=?1 AND owner=?2 AND axis=?3
                  AND (?4=0 OR task='repair')",
                params![
                    scope.project,
                    scope.owner,
                    serde_json::to_string(&axis)?,
                    axis == Axis::Recovery
                ],
            )? > 0;
            // A broader analogy must not silently re-create the withdrawn
            // preference. Only fresh, direct evidence can teach it again.
            ledger::suppress(
                &tx,
                &Context {
                    scope: scope.clone(),
                    axis,
                    task: String::new(),
                    component: String::new(),
                }
                .key(),
            )?;
        }
        tx.commit()?;
        Ok(Some(removed))
    }
}
