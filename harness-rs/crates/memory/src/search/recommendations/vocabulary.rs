//! Concrete subject names for advice in the absence of a local model.
//! A shared topic may retrieve a statement. It is never a profile fact,
//! a reason to rewrite one, or an instruction about what the user likes.

use super::{Choice, Entry, IdentityQuery};
use crate::Store;
use anyhow::Result;
use std::collections::HashMap;
use std::sync::LazyLock;
use worldbase_protocol::types::WorkspaceMemorySearchOptions;

// Deliberately skip generic nouns (things, interests, activities, products),
// adjectives and personal or medical categories. Require a single subject
// on *both* sides. For example, a book about JavaScript is not evidence of
// a preferred JavaScript tool or a preferred kind of leisure reading.
const SUBJECTS: &[&str] = &[
    "books novel fiction nonfiction literature author audiobook ebook reading 读物 书籍 书单 小说 散文 文学 电子书 看书 读书",
    "cinema movies film films movie television tv sitcom streaming 电影 影片 电视 电视剧 剧集 动画片 喜剧 科幻片 纪录片",
    "music song album jazz piano concert playlist guitar 音乐 歌曲 歌单 音乐会 专辑 吉他 钢琴 爵士",
    "games game gaming rpg rpgs videogame 游戏 主机游戏 掌机 手游 桌游",
    "camera lens photography tripod cameras 摄影 相机 镜头 拍照",
    "meal food dish dishes dinner lunch breakfast brunch cuisine dining restaurant eatery recipe cooking seafood meat vegan vegetarian 食物 饮食 美食 菜谱 菜品 餐厅 早饭 早餐 午饭 午餐 晚饭 晚餐 海鲜 素食",
    "beverage drinks coffee espresso latte tea beverages 饮品 饮料 咖啡 拿铁 奶茶 绿茶 红茶 茶叶",
    "baking cake pastry dessert chocolate icecream pastries 烘焙 蛋糕 甜点 甜品 面包 巧克力",
    "hiking trekking camping outdoor outdoors 徒步 户外 露营 登山 爬山",
    "gym workout fitness exercise cardio yoga pilates 健身 瑜伽 锻炼 有氧 运动健身",
    "apparel clothing clothes outfit fashion wardrobe jacket dress shirt 衣服 衣物 服装 穿搭 外套 衬衫 连衣裙",
    "shoes sneakers footwear boots 鞋子 鞋款 球鞋 靴子",
    "fragrance perfume cologne 香水 香氛 香味",
    "skincare moisturizer cleanser cosmetics lotion makeup sunscreen 护肤 防晒 洁面 化妆品 彩妆",
    "haircare shampoo conditioner 洗发水 护发素 洗护",
    "hotel motel resort hostel lodging accommodation homestay airbnb 酒店 旅馆 住宿 民宿 青旅",
    "flight airline airplane airfare 航班 机票 航空 飞机 机场",
    "transit subway train railway railroad metro bus transport transportation ridesharing commute commuting 公交 地铁 铁路 通勤 轨道交通 火车 高铁",
    "car automotive automobile vehicle suv sedan driving 汽车 轿车 车型 驾驶",
    "tourism sightseeing tourist destination vacation travelling travel 旅行 旅游 景点 观光 度假",
    "city cities neighborhood housing apartment 城市 社区 公寓 住房",
    "furniture furnishings decor sofa chair desk couch couches 家具 椅子 沙发 书桌 家装 装潢",
    "cat cats dog dogs pet pets puppy kitten 宠物 猫咪 小猫 狗狗 小狗",
    "gardening garden flowers plants 园艺 植物 花园 盆栽",
    "phone smartphone handset cellphone android iphone ios 手机 移动端 安卓",
    "headphones headset earbud earphones 耳机 耳麦",
    "laptop notebook pc computer ultrabook macbook 笔电 电脑 笔记本电脑 台式机",
    "keyboard keycap 键盘 键帽",
    "monitor screen 显示器 屏幕",
    "editor editors ide vim neovim emacs vscode 编辑器 开发环境",
    "terminal terminals shell zsh bash powershell 终端 命令行",
    "browser browsers firefox chromium safari 浏览器",
    "programming javascript typescript python rust golang compiler coding 编程 程序设计 编译器",
    "testing tests pytest unittest vitest junit 测试 单测 回归测试",
    "database databases sql sqlite postgresql postgres mysql 数据库 存储引擎",
    "chart visualization diagram 图表 可视化 流程图",
    "notes notetaking markdown 笔记 记事本",
];

// Concrete relationships useful for choices. Keep the history index
// unchanged: a proposed product need not have been discussed previously.
// The first word names a parent domain or introduces a new family.
const CHOICES: &[&str] = &[
    "car cars suvs limousines hatchback convertible 轿跑 车辆",
    "transit buses trams ferries ferry 轮渡 渡轮",
    "cinema shows comedy comedies documentary documentaries sitcoms romcom anime showtime netflix hulu 影剧 美剧 番剧 动漫 剧情片 动作片",
    "books biography biographies memoir paperback hardcover author novelist anthology 童书 传记 诗集 书目",
    "music violin cello vinyl saxophone 古典乐 爵士乐 摇滚乐 唱片 小提琴 萨克斯",
    "meal dine snack lunchbox takeout ingredients pasta tofu steak vegetable fruit soup sandwich 外卖 食材 零食 小吃 点心 蔬菜 水果 主食 晚餐 菜肴 火锅 食谱 便当",
    "beverage juice smoothie cafe soda caffeine mocktail 茶饮 果汁 咖啡因 汽水 鲜奶",
    "clothing textile fabrics fabric trousers sweater pants jeans outerwear skirts coats scarves suit blazer uniform 上衣 大衣 裤子 裙子 卫衣 毛衣 牛仔裤 面料",
    "fragrance deodorant 香调 淡香水",
    "skincare eyeshadow lipstick mascara blush concealer eyeliner 口红 眼影 眼线 唇膏 面霜 乳液 睫毛膏 洗面奶",
    "haircare hairspray barber haircut hairstyle 发型 洗发 护发",
    "fitness gymnasium aerobics treadmill dumbbell kettlebell 跑步机 哑铃 普拉提 健身房",
    "hotel accommodations lodging hotelier guestrooms guesthouse lodgings inns motels 客房 宾馆 青年旅舍 旅店",
    "transit tram taxi cab rail rideshare carpool 轻轨 出租车 网约车 电车 班车",
    "flight airport aviation 航空公司 客机",
    "city suburb neighbourhood relocation relocate relocating 租房 小区 居住地 居住区",
    "furniture interiors furnishing upholstery mattress armchair bookcase 床垫 家居 茶几 书架 书柜 座椅",
    "phone cellphones smartphones 安卓机 智能手机",
    "laptop chromebook 台式电脑 轻薄本 一体机",
    "camera dslr mirrorless 摄像机 微单 单反",
    "phoneaccessory phonecase 保护壳 保护套",
    "pointingdevice touchpad mouse trackpad trackball mice 鼠标 触控板 轨迹球 触摸板",
    "education lesson classroom coursework course tutorial tutoring tutor learning textbook exam exams curriculum 课程 讲座 教材 教程 备考 复习方法 学习方法",
    "sports football baseball basketball tennis soccer badminton volleyball stadium 足球 篮球 体育赛事 乒乓球 羽毛球 棒球 网球 排球",
    "relaxation meditation mindfulness 冥想 放松练习 放松方式",
    "hiking mountaineering climbing backpacking 攀岩 旅行装备 登山装备",
    "debugging debugger breakpoint tracepoint profiler 调试器 调试工具 性能分析器",
    "repository git mercurial subversion 版本管理 版本控制 代码仓库",
    "frontendframework jquery vue angular svelte reactjs vuejs 前端框架",
    "packageinstaller pnpm yarn npm pip 包管理器 包管理工具",
    "testing playwright cypress mocha jest 测试框架 端到端测试",
    "buildsystem vite esbuild rollup webpack gradle bazel cmake 编译工具 构建工具 打包工具",
    "container docker podman kubernetes 容器 镜像仓库",
    "fileformat tsv jsonl parquet csv yaml xlsx 文件格式 数据格式 导出格式",
    "messaging slack discord irc 即时通讯 通讯工具 聊天工具",
];

#[derive(Default)]
struct Subjects {
    words: HashMap<&'static str, usize>,
    phrases: Vec<(&'static str, usize)>,
}

impl Subjects {
    fn build(choices: bool) -> Self {
        let mut index = Self::default();
        let extra = if choices { CHOICES } else { &[] };
        for (next, line) in SUBJECTS.iter().chain(extra.iter()).enumerate() {
            index.add(line, next);
        }
        index
    }

    fn add(&mut self, line: &'static str, next: usize) {
        let family = line.split_whitespace().next().unwrap();
        let id = *self.words.get(family).unwrap_or(&next);
        for name in line.split_whitespace() {
            if name.is_ascii() {
                self.words.insert(name, id);
            } else {
                self.phrases.push((name, id));
            }
        }
    }
}

// Extra names for retrospective searches over conversations only. These
// can suggest related reading, but must not create or expand user facts.
const HISTORY: &[&str] = &[
    "education academic scholarly conference proceedings journal publication preprint dissertation research 学术 论文 期刊 预印本 文献 研究报告 学术会议",
    "cinema comedian comedians standup documentary screenplay streaming 音视频 脱口秀 影剧 流媒体",
    "music musician musicians gig gigs festival band 歌手 演出 音乐节 演唱会 乐队",
    "phone charger chargers powerbank battery smartphone handset 充电宝 移动电源 手机电池",
    "cycling bike bicycle bikes cyclist 自行车 单车 骑行",
    "sports races tournament triathlon marathon championships 赛事 锦标赛 运动会 马拉松",
    "place museum exhibition gallery exhibit museums 展览 博物馆 美术馆 展馆",
    "appliance kitchen oven refrigerator fridge dishwasher microwave stove kettle toaster cooker 家电 厨具 厨房 烤箱 冰箱 微波炉 灶具",
    "flight airlines airline airport boarded flights layover boarding 航班 乘机 转机 登机 航空",
    "furniture drawer nightstand shelving sofa 橱柜 床头柜 家具",
    "repository branch branches rebase merge commit checkout 代码提交 分支 合并请求",
    "deliverypipeline deployment staging rollout rollback deploy hotfix production 灰度发布 发布流程 部署 容灾 回滚",
    "testing coverage regression testcase mocks assertion runner 测试覆盖率 回归 断言 冒烟测试",
    "database migration schema transaction 索引 数据迁移 事务 迁移脚本",
    "observability monitoring tracing metrics telemetry 告警 指标 监控 链路追踪",
    "performance latency throughput benchmarks profiling optimization startup 性能 延时 吞吐 基准测试 冷启动",
    "dependencies dependency lockfile dependencies 依赖版本 依赖管理 锁文件",
    "accessibility keyboardnavigation contrast screenreader 无障碍 键盘导航 读屏 对比度",
    "localization translation locale locales internationalization multilingual 翻译 本地化 国际化 多语言",
];

pub(in crate::search) fn history_topic(text: &str) -> Option<usize> {
    static INDEX: LazyLock<Subjects> = LazyLock::new(|| {
        let mut index = Subjects::build(true);
        for (n, line) in HISTORY.iter().enumerate() {
            index.add(line, n + SUBJECTS.len() + CHOICES.len());
        }
        index
    });
    classify(&INDEX, text, true)
}

pub(in crate::search) fn single_topic(text: &str) -> Option<usize> {
    static INDEX: LazyLock<Subjects> = LazyLock::new(|| Subjects::build(false));
    classify(&INDEX, text, false)
}

pub(super) fn choice_topic(text: &str) -> Option<usize> {
    static INDEX: LazyLock<Subjects> = LazyLock::new(|| Subjects::build(true));
    classify(&INDEX, text, true)
}

fn classify(index: &Subjects, text: &str, choice: bool) -> Option<usize> {
    let lower = text.to_ascii_lowercase();
    let mut found = None;
    let mut tokens = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .peekable();
    while let Some(token) = tokens.next() {
        // Match whole compounds first, never replace substrings inside
        // unrelated tokens. The object of a coffee-table query is furniture.
        let compound = match (token, tokens.peek().copied().unwrap_or("")) {
            ("tv" | "television" | "streaming", "show" | "shows" | "series") if choice => {
                Some("cinema")
            }
            ("video", "conferencing" | "call" | "meetings") if choice => Some(""),
            ("floral" | "scent" | "perfume" | "fragrance", "notes") if choice => Some("fragrance"),
            ("hot" | "iced", "chocolate") if choice => Some("beverage"),
            ("plant", "based") if choice && lower.contains("diet") => Some("food"),
            ("software", "testing") if choice => Some("testing"),
            ("train", "for" | "to" | "with" | "your" | "our" | "their") if choice => Some(""),
            ("remote", "desktop") if choice => Some(""),
            ("power", "bank" | "banks") if index.words.contains_key("powerbank") => Some("phone"),
            ("charging", "pad" | "pads" | "cable" | "cables")
                if index.words.contains_key("powerbank") =>
            {
                Some("phone")
            }
            ("coffee" | "dining", "table" | "tables") => Some("furniture"),
            ("dining", "room")
            | ("coffee", "maker" | "makers")
            | ("tea", "kettle" | "kettles")
            | ("phone", "case" | "cases")
            | ("terminal", "illness")
            | ("train", "a" | "my" | "the") => Some(""),
            ("skin", "care") => Some("skincare"),
            ("hair", "care") => Some("haircare"),
            ("ice", "cream") => Some("icecream"),
            ("video" | "computer", "game" | "games") => Some("game"),
            ("game", "console" | "consoles") => Some("game"),
            ("science", "fiction") => Some(""),
            ("hotel", "room" | "rooms") => Some("lodging"),
            _ => None,
        };
        let word = if let Some(name) = compound {
            tokens.next();
            name
        } else {
            token
        };
        let id = index.words.get(word).or_else(|| {
            word.strip_suffix('s')
                .filter(|s| s.len() >= 4)
                .and_then(|s| index.words.get(s))
        });
        if let Some(&id) = id {
            if found.replace(id).is_some_and(|prev| prev != id) {
                return None;
            }
        }
    }
    if !lower.is_ascii() {
        for &(phrase, id) in &index.phrases {
            if lower.contains(phrase) && found.replace(id).is_some_and(|prev| prev != id) {
                return None;
            }
        }
    }
    found
}

// Strip a subordinate property only if the head is already a concrete
// subject. Never rewrite the preference itself. "Hotels with a gym" still
// carries the condition when presented, but cannot stand for a love of gyms.
pub(super) fn head(text: &str) -> &str {
    static RELATIVE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?ix)
            \s+(?:that|which|whose|where|based\s+on|with(?:out)?|featuring|containing|made\s+(?:from|of)|
            to\s+(?:avoid|prevent)|because|due\s+to|as\s+(?:i|they)|when|for\s+(?:my|their|our))\s+").unwrap()
    });
    if let Some(boundary) = RELATIVE.find(text) {
        let noun = text[..boundary.start()].trim();
        if choice_topic(noun).is_some() {
            return noun;
        }
    }
    if let Some((attribute, noun)) = text.rsplit_once('的') {
        if (attribute.starts_with(['有', '带', '含', '配'])
            || attribute.starts_with("没有")
            || attribute.starts_with("不带")
            || attribute.starts_with("不含"))
            && !attribute.contains(['和', '或', '、', '，'])
            && choice_topic(noun).is_some()
        {
            return noun;
        }
    }
    text
}

// Some direct questions name the intended activity instead of a product.
// Stop if the question asks for more than one service or beneficiary.
pub(super) fn service(text: &str) -> Option<usize> {
    static REQUESTS: LazyLock<Vec<(regex::Regex, &'static str)>> = LazyLock::new(|| {
        [
        (r"(?ix)\b(?:where\s+(?:(?:should|could|can|do)\s+i|to)|(?:places?|somewhere|locations?)\s+(?:for\s+me\s+)?to)\s+(?:stay|spend\s+the\s+night)\b|我(?:应该|可以|该)?住哪(?:儿|里)|我(?:该|想)?在哪(?:儿|里)住", "hotel"),
        (r"(?ix)\b(?:where\s+(?:(?:should|could|can|do)\s+i|to)|(?:places?|somewhere|spots?)\s+(?:for\s+me\s+)?to)\s+(?:eat|dine|have\s+(?:lunch|dinner|breakfast))\b|我(?:应该|可以|该)?去哪(?:儿|里)吃饭|我(?:应该|可以|该)?吃什么", "meal"),
        (r"(?ix)\b(?:how\s+(?:can|should|could)\s+i|ways?\s+(?:for\s+me\s+)?to)\s+(?:get\s+around|commute|travel\s+between)\b|我(?:应该|可以|该)?怎么通勤", "transit"),
    ].into_iter().map(|(pattern,word)|(regex::Regex::new(pattern).unwrap(),word)).collect()
    });
    if text.contains(['、', '或', '和'])
        || text.split_whitespace().any(|s| matches!(s, "and" | "or"))
    {
        return None;
    }
    let mut domains = REQUESTS
        .iter()
        .filter_map(|(rule, name)| rule.is_match(text).then_some(name));
    let topic = *domains.next()?;
    if domains.next().is_some() {
        return None;
    }
    choice_topic(topic)
}

/// Never fan out across identities. This is a fallback after the normal
/// keyword path; do not displace an exact result or select an arbitrary
/// subset from a large group of competing constraints.
pub(in crate::search) fn supplement(
    store: &Store,
    options: &WorkspaceMemorySearchOptions,
    hits: &mut Vec<Entry>,
) -> Result<()> {
    if (!options.memory_types.is_empty() && !options.memory_types.iter().any(|t| t == "user_trait"))
        || options
            .scopes
            .iter()
            .filter(|s| s.scope_type.trim() == "user")
            .count()
            != 1
        || options.scopes.iter().any(|s| {
            matches!(s.scope_type.trim(), "channel" | "group")
                || (s.scope_type.trim() == "user" && s.scope_id.trim().starts_with("im-"))
        })
        || hits.iter().any(|e| super::subject(e).is_some())
    {
        return Ok(());
    }
    let Some(query) = options
        .query
        .as_deref()
        .filter(|q| super::decision_header(q).chars().take(381).count() <= 380)
    else {
        return Ok(());
    };
    let Some(choice) = Choice::parse(query).filter(|c| !c.other) else {
        return Ok(());
    };
    // A request for debugging help or an instruction to operate software
    // can contain an incidental item. Only expand requests for choices.
    static REQUEST: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r"(?ix)
            \b(?:recommend(?:ations?|ed)?|suggest(?:ions?)?|options?|ideas?|
                 help\s+me\s+(?:choose|pick|find)|(?:looking|searching)\s+for|
                 (?:what|which)\s+(?:are\s+(?:the|some)|would|is\s+(?:a|the)|.*?\s+should\s+i))\b|
            推荐|帮我选|替我选|我该选|想找|有什么好|想买|帮我挑|怎么选
        ",
        )
        .unwrap()
    });
    let inferred = service(choice.target);
    if (inferred.is_none() && !REQUEST.is_match(query)) || super::incidental(query) {
        return Ok(());
    }
    let Some(topic) = inferred.or_else(|| choice_topic(choice.target)) else {
        return Ok(());
    };
    let mut extra = Vec::new();
    for e in store.recall_user_scope_facts(&options.scopes, &[], false, 100)? {
        if e.pinned
            || IdentityQuery::contains_identifier(&e)
            || hits.iter().any(|hit| e.id == hit.id)
        {
            continue;
        }
        if super::subject(&e)
            .as_deref()
            .and_then(|s| choice_topic(head(s)))
            == Some(topic)
        {
            if extra.len() == 2 {
                return Ok(());
            }
            extra.push(e);
        }
    }
    hits.extend(extra);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compounds_and_mixed_subjects_do_not_create_a_second_interest() {
        let furniture = single_topic("家具");
        assert!(furniture.is_some());
        assert_eq!(single_topic("ideas for coffee tables"), furniture);
        assert_ne!(single_topic("coffee"), furniture);
        assert_eq!(single_topic("skin care"), single_topic("护肤"));
        assert_eq!(
            single_topic("Can you recommend a skin-care routine?"),
            single_topic("护肤")
        );
        for q in [
            "a series to binge-read",
            "terminal illness",
            "what would you do to train a puppy on the train?",
            "bookstore",
            "编程读物",
            "科幻小说和音乐",
        ] {
            assert_eq!(single_topic(q), None, "{q}");
        }
    }
}
