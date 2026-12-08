//! Minimal iCalendar reader for published Outlook calendars: busy, timed events with simple recurrences.
//! Floating / TZID times are read as machine-local wall-clock time; `Z` times are converted to local.

use chrono::{DateTime, Datelike, Duration, Local, NaiveDate, NaiveDateTime, TimeZone, Utc, Weekday};
use serde::Serialize;
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Meeting {
    pub title: String,
    pub start: i64,
    pub end: i64,
}

#[derive(Default)]
struct Event {
    uid: String,
    title: String,
    start: Option<NaiveDateTime>,
    end: Option<NaiveDateTime>,
    duration: Option<i64>,
    rrule: Option<HashMap<String, String>>,
    exdates: Vec<NaiveDateTime>,
    recurrence_id: Option<NaiveDateTime>,
    skip: bool,
}

fn unfold(s: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in s.lines() {
        if (line.starts_with(' ') || line.starts_with('\t')) && !out.is_empty() {
            out.last_mut().unwrap().push_str(&line[1..]);
        } else {
            out.push(line.to_string());
        }
    }
    out
}

fn unescape(s: &str) -> String {
    s.replace("\\n", " ").replace("\\N", " ").replace("\\,", ",").replace("\\;", ";").replace("\\\\", "\\")
}

/// Returns None for all-day dates (no time part).
fn parse_dt(value: &str) -> Option<NaiveDateTime> {
    let v = value.trim();
    if v.len() < 15 {
        return None;
    }
    let naive = NaiveDateTime::parse_from_str(&v[..15], "%Y%m%dT%H%M%S").ok()?;
    if v.ends_with('Z') {
        Some(Utc.from_utc_datetime(&naive).with_timezone(&Local).naive_local())
    } else {
        Some(naive)
    }
}

fn parse_duration(v: &str) -> Option<i64> {
    let v = v.trim().trim_start_matches('+');
    let rest = v.strip_prefix('P')?;
    let (mut total, mut num) = (0i64, String::new());
    for c in rest.chars() {
        match c {
            '0'..='9' => num.push(c),
            'T' => {}
            _ => {
                let n: i64 = num.parse().ok()?;
                num.clear();
                total += n * match c {
                    'W' => 604_800,
                    'D' => 86_400,
                    'H' => 3_600,
                    'M' => 60,
                    'S' => 1,
                    _ => return None,
                };
            }
        }
    }
    Some(total)
}

fn parse_events(ics: &str) -> Vec<Event> {
    let mut events = Vec::new();
    let mut cur: Option<Event> = None;
    for line in unfold(ics) {
        let line = line.trim_end();
        if line == "BEGIN:VEVENT" {
            cur = Some(Event::default());
            continue;
        }
        if line == "END:VEVENT" {
            if let Some(e) = cur.take() {
                events.push(e);
            }
            continue;
        }
        let Some(e) = cur.as_mut() else { continue };
        let Some((head, value)) = line.split_once(':') else { continue };
        let name = head.split(';').next().unwrap_or("").to_ascii_uppercase();
        match name.as_str() {
            "UID" => e.uid = value.to_string(),
            "SUMMARY" => e.title = unescape(value),
            "DTSTART" => match parse_dt(value) {
                Some(d) => e.start = Some(d),
                None => e.skip = true, // all-day
            },
            "DTEND" => e.end = parse_dt(value),
            "DURATION" => e.duration = parse_duration(value),
            "RRULE" => {
                e.rrule = Some(
                    value
                        .split(';')
                        .filter_map(|kv| kv.split_once('='))
                        .map(|(k, v)| (k.to_ascii_uppercase(), v.to_string()))
                        .collect(),
                )
            }
            "EXDATE" => e.exdates.extend(value.split(',').filter_map(parse_dt)),
            "RECURRENCE-ID" => e.recurrence_id = parse_dt(value),
            "STATUS" if value.eq_ignore_ascii_case("CANCELLED") => e.skip = true,
            "TRANSP" if value.eq_ignore_ascii_case("TRANSPARENT") => e.skip = true,
            "X-MICROSOFT-CDO-BUSYSTATUS" if value.eq_ignore_ascii_case("FREE") => e.skip = true,
            _ => {}
        }
    }
    events
}

fn weekday_of(code: &str) -> Option<Weekday> {
    Some(match code {
        "MO" => Weekday::Mon,
        "TU" => Weekday::Tue,
        "WE" => Weekday::Wed,
        "TH" => Weekday::Thu,
        "FR" => Weekday::Fri,
        "SA" => Weekday::Sat,
        "SU" => Weekday::Sun,
        _ => return None,
    })
}

/// "MO", "2TU", "-1FR" → (ordinal, weekday)
fn byday(s: &str) -> Option<(i32, Weekday)> {
    let split = s.len().checked_sub(2)?;
    let n = &s[..split];
    Some((if n.is_empty() { 0 } else { n.parse().ok()? }, weekday_of(&s[split..])?))
}

fn nth_weekday(year: i32, month: u32, n: i32, wd: Weekday) -> Option<NaiveDate> {
    if n > 0 {
        let first = NaiveDate::from_ymd_opt(year, month, 1)?;
        let shift = (7 + wd.num_days_from_monday() as i64 - first.weekday().num_days_from_monday() as i64) % 7;
        let d = first + Duration::days(shift + 7 * (n as i64 - 1));
        (d.month() == month).then_some(d)
    } else {
        let next = if month == 12 { NaiveDate::from_ymd_opt(year + 1, 1, 1)? } else { NaiveDate::from_ymd_opt(year, month + 1, 1)? };
        let last = next - Duration::days(1);
        let shift = (7 + last.weekday().num_days_from_monday() as i64 - wd.num_days_from_monday() as i64) % 7;
        let d = last - Duration::days(shift + 7 * (-n as i64 - 1));
        (d.month() == month).then_some(d)
    }
}

/// Occurrence start times of a recurring event up to `limit` (inclusive).
fn expand(start: NaiveDateTime, rule: &HashMap<String, String>, limit: NaiveDateTime) -> Vec<NaiveDateTime> {
    let interval: i64 = rule.get("INTERVAL").and_then(|v| v.parse().ok()).unwrap_or(1).max(1);
    let count: Option<usize> = rule.get("COUNT").and_then(|v| v.parse().ok());
    let until = rule.get("UNTIL").and_then(|v| {
        parse_dt(v).or_else(|| NaiveDate::parse_from_str(&v[..8.min(v.len())], "%Y%m%d").ok().map(|d| d.and_hms_opt(23, 59, 59).unwrap()))
    });
    let end = until.map_or(limit, |u| u.min(limit));
    let time = start.time();
    let date0 = start.date();
    let days: Vec<(i32, Weekday)> = rule.get("BYDAY").map(|v| v.split(',').filter_map(byday).collect()).unwrap_or_default();
    let monthday: Option<u32> = rule.get("BYMONTHDAY").and_then(|v| v.parse().ok());
    let freq = rule.get("FREQ").map(String::as_str).unwrap_or("");

    // Candidate dates for period k (already sorted within the period).
    let period = |k: i64| -> Vec<NaiveDate> {
        match freq {
            "DAILY" => vec![date0 + Duration::days(k * interval)],
            "WEEKLY" => {
                let monday = date0 - Duration::days(date0.weekday().num_days_from_monday() as i64) + Duration::weeks(k * interval);
                let mut wds: Vec<Weekday> = days.iter().map(|d| d.1).collect();
                if wds.is_empty() {
                    wds.push(date0.weekday());
                }
                let mut v: Vec<NaiveDate> = wds.iter().map(|w| monday + Duration::days(w.num_days_from_monday() as i64)).collect();
                v.sort();
                v
            }
            "MONTHLY" | "YEARLY" => {
                let months = k * interval * if freq == "YEARLY" { 12 } else { 1 };
                let idx = date0.year() as i64 * 12 + date0.month0() as i64 + months;
                let (y, m) = ((idx / 12) as i32, (idx % 12) as u32 + 1);
                if let Some((n, wd)) = days.first().copied() {
                    nth_weekday(y, m, if n == 0 { 1 } else { n }, wd).into_iter().collect()
                } else {
                    NaiveDate::from_ymd_opt(y, m, monthday.unwrap_or(date0.day())).into_iter().collect()
                }
            }
            _ => Vec::new(),
        }
    };

    let mut out = Vec::new();
    if period(0).is_empty() && !matches!(freq, "MONTHLY" | "YEARLY") {
        return out;
    }
    for k in 0..20_000 {
        let first_of_period = period(k).first().copied();
        for d in period(k) {
            let at = d.and_time(time);
            if at < start {
                continue;
            }
            if at > end || count.is_some_and(|c| out.len() >= c) {
                return out;
            }
            out.push(at);
        }
        // Monthly/yearly periods can be empty (e.g. the 31st); only stop once past the window.
        if first_of_period.is_none() {
            if k > 1200 {
                break;
            }
        } else if first_of_period.unwrap().and_time(time) > end {
            break;
        }
        if count.is_some_and(|c| out.len() >= c) {
            break;
        }
    }
    out
}

fn to_ts(d: NaiveDateTime) -> Option<i64> {
    Local.from_local_datetime(&d).earliest().map(|t| t.timestamp())
}

fn local_naive(ts: i64) -> NaiveDateTime {
    DateTime::from_timestamp(ts, 0).unwrap_or_default().with_timezone(&Local).naive_local()
}

/// Downloads a published calendar (`webcal://` accepted).
pub fn fetch(url: &str) -> std::result::Result<String, String> {
    let url = url.replacen("webcal://", "https://", 1);
    ureq::get(&url)
        .call()
        .map_err(|e| format!("calendar fetch failed: {e}"))?
        .into_string()
        .map_err(|e| e.to_string())
}

/// Meetings overlapping [from, to) (unix seconds), sorted by start.
pub fn meetings_between(ics: &str, from: i64, to: i64) -> Vec<Meeting> {
    let events = parse_events(ics);
    let limit = local_naive(to);
    // Occurrences replaced by an explicit override (same UID + RECURRENCE-ID).
    let overridden: Vec<(String, NaiveDateTime)> = events
        .iter()
        .filter_map(|e| e.recurrence_id.map(|r| (e.uid.clone(), r)))
        .collect();
    let mut out = Vec::new();
    for e in events.iter().filter(|e| !e.skip) {
        let Some(start) = e.start else { continue };
        let len = match (e.end, e.duration) {
            (Some(end), _) => (end - start).num_seconds(),
            (None, Some(d)) => d,
            _ => 0,
        };
        if len <= 0 {
            continue;
        }
        let starts = match &e.rrule {
            Some(rule) if e.recurrence_id.is_none() => expand(start, rule, limit)
                .into_iter()
                .filter(|s| !e.exdates.contains(s) && !overridden.iter().any(|(u, r)| *u == e.uid && r == s))
                .collect(),
            _ => vec![start],
        };
        for s in starts {
            let Some(a) = to_ts(s) else { continue };
            let b = a + len;
            if a < to && b > from {
                out.push(Meeting { title: e.title.clone(), start: a, end: b });
            }
        }
    }
    out.sort_by_key(|m| (m.start, m.end));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ts(y: i32, m: u32, d: u32, h: u32) -> i64 {
        to_ts(NaiveDate::from_ymd_opt(y, m, d).unwrap().and_hms_opt(h, 0, 0).unwrap()).unwrap()
    }

    const ICS: &str = "BEGIN:VCALENDAR\r
BEGIN:VEVENT\r
UID:a\r
SUMMARY:Daily\\, sync\r
DTSTART;TZID=W. Europe Standard Time:20260105T090000\r
DTEND;TZID=W. Europe Standard Time:20260105T093000\r
RRULE:FREQ=WEEKLY;BYDAY=MO,WE\r
EXDATE;TZID=W. Europe Standard Time:20260107T090000\r
END:VEVENT\r
BEGIN:VEVENT\r
UID:a\r
RECURRENCE-ID;TZID=W. Europe Standard Time:20260112T090000\r
SUMMARY:Moved\r
DTSTART;TZID=W. Europe Standard Time:20260112T140000\r
DTEND;TZID=W. Europe Standard Time:20260112T150000\r
END:VEVENT\r
BEGIN:VEVENT\r
UID:b\r
SUMMARY:Holiday\r
DTSTART;VALUE=DATE:20260106\r
END:VEVENT\r
BEGIN:VEVENT\r
UID:c\r
SUMMARY:Free slot\r
TRANSP:TRANSPARENT\r
DTSTART:20260106T100000\r
DTEND:20260106T110000\r
END:VEVENT\r
END:VCALENDAR\r
";

    #[test]
    fn weekly_rule_with_exdate_override_and_filters() {
        let all = meetings_between(ICS, ts(2026, 1, 1, 0), ts(2026, 1, 20, 0));
        let titles: Vec<_> = all.iter().map(|m| (m.title.as_str(), m.start)).collect();
        assert_eq!(
            titles,
            vec![
                ("Daily, sync", ts(2026, 1, 5, 9)),
                // Wed 7th excluded, Mon 12th moved
                ("Moved", ts(2026, 1, 12, 14)),
                ("Daily, sync", ts(2026, 1, 14, 9)),
                ("Daily, sync", ts(2026, 1, 19, 9)),
            ]
        );
        assert_eq!(all[0].end - all[0].start, 1800);
    }

    #[test]
    fn window_restricts_results() {
        let day = meetings_between(ICS, ts(2026, 1, 5, 0), ts(2026, 1, 6, 0));
        assert_eq!(day.len(), 1);
    }

    #[test]
    fn monthly_nth_weekday_and_count() {
        let ics = "BEGIN:VEVENT\nUID:m\nSUMMARY:Review\nDTSTART:20260101T100000\nDTEND:20260101T110000\nRRULE:FREQ=MONTHLY;BYDAY=2TU;COUNT=2\nEND:VEVENT\n";
        let m = meetings_between(ics, ts(2026, 1, 1, 0), ts(2026, 12, 31, 0));
        // The series starts Jan 1 (a Thursday, not a 2nd Tuesday): Jan 13 and Feb 10 follow.
        assert_eq!(m.iter().map(|x| x.start).collect::<Vec<_>>(), vec![ts(2026, 1, 13, 10), ts(2026, 2, 10, 10)]);
    }
}
