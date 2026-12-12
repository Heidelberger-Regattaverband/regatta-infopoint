use crate::app::utils::HIGHLIGHT_SYMBOL;
use crate::app::utils::block;
use ::db::timekeeper::Timestamp;
use ::ratatui::buffer::Buffer;
use ::ratatui::crossterm::event::KeyCode;
use ::ratatui::crossterm::event::KeyEvent;
use ::ratatui::layout::Rect;
use ::ratatui::widgets::HighlightSpacing;
use ::ratatui::widgets::List;
use ::ratatui::widgets::ListItem;
use ::ratatui::widgets::ListState;
use ::ratatui::widgets::StatefulWidget;
use ::ratatui::widgets::Widget;

const DATE_FORMAT_STR: &str = "%H:%M:%S.%3f";

pub(crate) struct TimeStripTab {
    state: ListState,

    /// The latest database page, newest first; rendering never accesses SQL.
    timestamps: Vec<Timestamp>,
}

impl Widget for &mut TimeStripTab {
    fn render(self, area: Rect, buf: &mut Buffer) {
        let items: Vec<ListItem> = self
            .timestamps
            .iter()
            .rev()
            .map(|ts| ListItem::from(MyTimeStamp(ts)))
            .collect();

        // Create a List from all list items and highlight the currently selected one
        let list = List::new(items)
            .block(block())
            .highlight_symbol(HIGHLIGHT_SYMBOL)
            .highlight_spacing(HighlightSpacing::Always);

        // We need to disambiguate this trait method as both `Widget` and `StatefulWidget` share the
        // same method name `render`.
        StatefulWidget::render(list, area, buf, &mut self.state);
    }
}

impl TimeStripTab {
    pub(crate) fn new(timestamps: Vec<Timestamp>) -> Self {
        Self {
            state: ListState::default(),
            timestamps,
        }
    }

    pub(crate) fn handle_key_event(&mut self, event: KeyEvent) {
        match event.code {
            KeyCode::Up => self.state.select_previous(),
            KeyCode::Down => self.state.select_next(),
            KeyCode::Home => self.state.select_first(),
            KeyCode::End => self.state.select_last(),
            KeyCode::Char('h') => self.state.select(None),
            _ => {}
        }
    }

    pub(crate) fn selected_timestamp(&self) -> Option<&Timestamp> {
        self.timestamps.iter().rev().nth(self.state.selected()?)
    }

    /// Replace the display page without selecting a different timestamp at the old index.
    pub(crate) fn replace_timestamps(&mut self, timestamps: Vec<Timestamp>) {
        let selected_time = self.selected_timestamp().map(|timestamp| timestamp.time);
        self.timestamps = timestamps;
        self.state.select(selected_time.and_then(|time| {
            self.timestamps
                .iter()
                .rev()
                .position(|timestamp| timestamp.time == time)
        }));
    }
}

impl<'a> From<MyTimeStamp<'a>> for ListItem<'a> {
    fn from(value: MyTimeStamp<'a>) -> Self {
        let prefix: String = (value.0.split()).into();
        ListItem::new(format!(
            "{:5}  {}  {:3}  {:2}  {}",
            prefix,
            value.0.time.format(DATE_FORMAT_STR),
            value.0.heat_nr().unwrap_or_default(),
            value.0.bib().unwrap_or_default(),
            match value.0.is_persisted() {
                true => "\u{1F506}",
                false => "\u{1F329}",
            }
        ))
    }
}

struct MyTimeStamp<'a>(&'a Timestamp);

#[cfg(test)]
mod tests {
    use super::TimeStripTab;
    use crate::app::tests::timestamp;
    use ::ratatui::buffer::Buffer;
    use ::ratatui::crossterm::event::KeyCode;
    use ::ratatui::crossterm::event::KeyEvent;
    use ::ratatui::crossterm::event::KeyModifiers;
    use ::ratatui::layout::Rect;
    use ::ratatui::widgets::Widget;

    #[test]
    fn refresh_preserves_selection_by_precise_timestamp_and_uses_fresh_assignments() {
        let selected = timestamp(2, 100, 7);
        let mut tab = TimeStripTab::new(vec![timestamp(2, 200, 7), selected.clone(), timestamp(1, 0, 7)]);
        tab.state.select(Some(1));
        tab.replace_timestamps(vec![
            timestamp(3, 0, 7),
            timestamp(2, 200, 7),
            timestamp(2, 100, 12),
            timestamp(1, 0, 7),
            timestamp(0, 0, 7),
        ]);
        assert_eq!(tab.state.selected(), Some(2));
        let current = tab.selected_timestamp().unwrap();
        assert_eq!(current.time, selected.time);
        assert_eq!(current.heat_nr(), Some(12));
        assert_eq!(current.bib(), Some(256));
        assert!(current.is_persisted());
    }

    #[test]
    fn refresh_clears_a_removed_selection_without_selecting_a_different_row() {
        let mut tab = TimeStripTab::new(vec![timestamp(3, 0, 7), timestamp(2, 0, 7), timestamp(1, 0, 7)]);
        tab.state.select(Some(1));
        tab.replace_timestamps(vec![timestamp(3, 0, 7), timestamp(1, 0, 7)]);
        assert!(tab.state.selected().is_none());
        assert!(tab.selected_timestamp().is_none());
        tab.replace_timestamps(Vec::new());
        assert!(tab.selected_timestamp().is_none());
    }

    #[test]
    fn refreshed_pages_replace_the_display_instead_of_accumulating_session_history() {
        let mut tab = TimeStripTab::new((0..50).rev().map(|seconds| timestamp(seconds, 0, 7)).collect());
        tab.replace_timestamps((25..75).rev().map(|seconds| timestamp(seconds, 0, 7)).collect());
        assert_eq!(tab.timestamps.len(), 50);
        assert_eq!(tab.timestamps[0].time, timestamp(74, 0, 7).time);
        assert_eq!(tab.timestamps[49].time, timestamp(25, 0, 7).time);
        assert!(tab.state.selected().is_none());
    }

    #[test]
    fn navigation_and_rendering_use_the_displayed_oldest_first_order_without_sql() {
        let mut tab = TimeStripTab::new(vec![timestamp(3, 0, 7), timestamp(2, 0, 7), timestamp(1, 0, 7)]);
        tab.handle_key_event(KeyEvent::new(KeyCode::Home, KeyModifiers::NONE));
        assert_eq!(tab.selected_timestamp().unwrap().time, timestamp(1, 0, 7).time);
        tab.handle_key_event(KeyEvent::new(KeyCode::End, KeyModifiers::NONE));
        let mut buffer = Buffer::empty(Rect::new(0, 0, 80, 8));
        (&mut tab).render(buffer.area, &mut buffer);
        assert_eq!(tab.selected_timestamp().unwrap().time, timestamp(3, 0, 7).time);
        let text = buffer.content.iter().map(|cell| cell.symbol()).collect::<String>();
        assert!(text.find("00:00:01.000").unwrap() < text.find("00:00:03.000").unwrap());
        tab.handle_key_event(KeyEvent::new(KeyCode::Char('h'), KeyModifiers::NONE));
        assert!(tab.selected_timestamp().is_none());
    }
}
