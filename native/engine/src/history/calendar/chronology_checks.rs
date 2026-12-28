//! Invariants of history queries independent of fixture names and wall clocks.
use super::*;
#[test]
fn relative_weekends_always_move_seven_days_and_have_only_two_dates() {
    use chrono::{Datelike, Days, NaiveDate, Weekday};
    let first = NaiveDate::from_ymd_opt(2023, 1, 1).unwrap();
    for i in 0..(366 * 5) {
        let date = first.checked_add_days(Days::new(i)).unwrap();
        let recent = window("last weekend", date).unwrap();
        let earlier = window("two weekends ago", date).unwrap();
        assert_eq!(
            (recent.0.weekday(), recent.1.weekday()),
            (Weekday::Sat, Weekday::Sun)
        );
        assert_eq!(recent.0.succ_opt(), Some(recent.1));
        assert_eq!((recent.0 - earlier.0).num_days(), 7);
        assert!(recent.1 < date);
        assert_eq!(window("上周末", date), Some(recent));
        assert_eq!(window("上上周末", date), Some(earlier));
    }
}
#[test]
fn weighted_people_count_only_delivered_sources() {
    for n in 0..32 {
        let w = (0..n).map(|i| i % 3 + 1).collect::<Vec<usize>>();
        for sent in 0..=n {
            let count = json!({"weights":w});
            assert_eq!(
                delivered_count(&count, sent),
                w[..sent].iter().sum::<usize>()
            );
            assert_eq!(delivered_count(&Value::Null, sent), sent)
        }
    }
}
#[test]
fn dates_resolve_against_each_receipt_and_never_the_wall_clock() {
    for year in 1971..2100 {
        let base = Day::from_ymd_opt(year, 1, 2).unwrap();
        assert_eq!(
            month_window("in December", base).unwrap().1.year(),
            year - 1
        );
        assert_eq!(month_window("in January", base).unwrap().0.year(), year);
        assert_eq!(
            month_window("on February 29", base).is_some(),
            Day::from_ymd_opt(year - 1, 2, 29).is_some()
        );
    }
}
