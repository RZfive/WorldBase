//! A small collection of general subjects for local vector comparison.
//! Two descriptions can be close to the same subject without sharing terms.
//! These are not search expansions or labels attached to a user's profile.
use crate::local_model::{LocalModel, Vector};

const SUBJECTS: &[&str] = &[
    "food drink diet meals dishes ingredients breakfast cuisine cooking",
    "restaurants cafes dining out reservations eating out",
    "baking cake desserts coffee brew drinks",
    "travel destinations tourism sightseeing vacation visit",
    "accommodation hotel lodging stay rent",
    "travel transport transportation commute driving flights trains",
    "cars vehicles motor engine automotive",
    "living city home neighborhood community lifestyle housing",
    "furniture decoration interior design home furnishings decor",
    "sports workout gym exercises fitness training",
    "nature outdoors adventure activity hiking recreation",
    "clothes clothing fashion outfits footwear shopping style",
    "beauty care grooming skin hair cosmetics",
    "pets dogs cats animals adopting care",
    "music albums songs concerts instruments listening",
    "literature books reading novels authors",
    "movies shows video watch streaming cinema television series",
    "entertainment culture festivals events theater dance performance",
    "video games gaming play consoles online",
    "electronics phones mobile gadgets hardware technology devices",
    "computers PC laptop components keyboard mouse",
    "internet software app operating system security privacy",
    "software development programming coding languages frameworks tools editor",
    "web interface frontend development design UI UX",
    "building testing deployment debugging engineering workflow quality",
    "servers backend infrastructure cloud data storage",
    "education courses teaching study learning school training",
    "science research papers experiment methods sources",
    "art drawing painting photography creative materials",
    "image video generation editing visual graphics camera colors",
    "writing communication replies language tone translation",
    "news articles blogs social media websites online content",
    "office documents reporting spreadsheet presentation formatting",
    "collaboration team work productivity planning meetings calendar",
    "garden flowers plants decoration farming",
    "presents holidays gift party celebration occasions",
    "family parenting children kids babies care",
    "sustainability environment recycling green energy ecology",
    "business marketing sales management company finance",
    "projects crafting DIY making tools hobbies",
];

/// For a query q and preference p compute
/// max_t(sim(q,t) + sim(p,t)) - max_t sim(q,t) - max_t sim(p,t).
/// A shared best subject gives zero, unrelated ones a negative margin.
/// Only adjust the scores of *existing* candidates. Weak matches to
/// the subject list should neither add nor remove evidence.
pub(super) struct Subjects {
    probes: Vec<(Vector, f32)>,
    peak: f32,
}

impl Subjects {
    pub(super) fn new(model: &LocalModel, keywords: &Vector, query: &Vector) -> Self {
        let mut peak = 0.0f32;
        let probes = SUBJECTS
            .iter()
            .map(|text| {
                let vector = model.encode(text);
                let similarity =
                    0.55 * keywords.similarity(&vector) + 0.45 * query.similarity(&vector);
                peak = peak.max(similarity);
                (vector, similarity)
            })
            .collect();
        Self { probes, peak }
    }
    pub(super) fn agreement(&self, object: &Vector) -> f32 {
        if self.peak < 0.20 {
            return 0.0;
        }
        let mut best = 0.0f32;
        let mut common = 0.0f32;
        for (probe, score) in &self.probes {
            let local = object.similarity(probe);
            best = best.max(local);
            common = common.max(score + local);
        }
        if best < 0.20 {
            return 0.0;
        }
        (0.06 + common - self.peak - best).clamp(-0.09, 0.06)
    }
}
