use ::aquarius::messages::Heat;
use ::chrono::DateTime;
use ::chrono::Utc;
use ::db::timekeeper::Timestamp;
use ::ratatui::buffer::Buffer;
use ::ratatui::crossterm::event::KeyCode;
use ::ratatui::crossterm::event::KeyEvent;
use ::ratatui::layout::Constraint;
use ::ratatui::layout::Layout;
use ::ratatui::layout::Rect;
use ::ratatui::style::Color;
use ::ratatui::style::Style;
use ::ratatui::widgets::Block;
use ::ratatui::widgets::BorderType;
use ::ratatui::widgets::Padding;
use ::ratatui::widgets::Paragraph;
use ::ratatui::widgets::Widget;
use ::ratatui_textarea::Input;
use ::ratatui_textarea::TextArea;
use ::std::cell::RefCell;
use ::std::rc::Rc;

pub(crate) struct TimeStripTabPopup<'a> {
    input: TextArea<'a>,
    timestamp: Option<Timestamp>,

    // shared context
    heats: Rc<RefCell<Vec<Heat>>>,
}

impl Widget for &mut TimeStripTabPopup<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        let ts_split = self.timestamp.as_ref().unwrap().split();
        let block = Block::bordered()
            .border_type(BorderType::Rounded)
            .padding(Padding::horizontal(1))
            .title(format!(" {ts_split} "));

        // inner popup area
        let inner_area = block.inner(area);
        block.render(area, buf);

        let label_txt = "Lauf #:";
        // horizontal header layout: tabs, title
        let [label_area, input_area] = Layout::horizontal([
            Constraint::Length((label_txt.len() + 2).try_into().unwrap()),
            Constraint::Fill(1),
        ])
        .areas(inner_area);
        Paragraph::new(label_txt).render(label_area, buf);
        self.input.render(input_area, buf);
    }
}

impl TimeStripTabPopup<'_> {
    pub(crate) fn new(heats: Rc<RefCell<Vec<Heat>>>) -> Self {
        Self {
            input: TextArea::default(),
            timestamp: None,
            heats,
        }
    }

    pub(crate) fn is_visible(&self) -> bool {
        self.timestamp.is_some()
    }

    pub(crate) fn open(&mut self, timestamp: Timestamp) {
        self.input = TextArea::default();
        self.timestamp = Some(timestamp);
    }

    pub(crate) fn close(&mut self) {
        self.timestamp = None;
    }

    pub(crate) fn update_timestamp(&mut self, timestamp: Option<Timestamp>) {
        self.timestamp = timestamp;
        self.validate();
    }

    /// Return a validated assignment; the app closes the popup only after SQL succeeds.
    pub(crate) fn handle_key_event(&mut self, event: KeyEvent) -> Option<(DateTime<Utc>, i16)> {
        match event.code {
            KeyCode::Esc => {
                if self.input.is_empty() {
                    self.close();
                } else {
                    self.input.delete_line_by_head();
                    self.validate();
                }
            }
            KeyCode::Enter => {
                let heat_nr = self.validate()?;
                return self.timestamp.as_ref().map(|timestamp| (timestamp.time, heat_nr));
            }
            _ => {
                let input: Input = event.into();
                if self.input.input(input) {
                    self.validate();
                }
            }
        }
        None
    }

    fn validate(&mut self) -> Option<i16> {
        let heat_nr = self.input.lines()[0]
            .parse::<i16>()
            .ok()
            .filter(|heat_nr| self.heats.borrow().iter().any(|heat| heat.number == *heat_nr));
        if heat_nr.is_some() {
            self.input.set_style(Style::default().fg(Color::LightGreen));
        } else {
            self.input.set_style(Style::default().fg(Color::LightRed));
        }
        heat_nr
    }
}

#[cfg(test)]
mod tests {
    use super::TimeStripTabPopup;
    use crate::app::tests::timestamp;
    use ::ratatui::crossterm::event::KeyCode;
    use ::ratatui::crossterm::event::KeyEvent;
    use ::ratatui::crossterm::event::KeyModifiers;
    use ::std::cell::RefCell;
    use ::std::rc::Rc;

    fn popup() -> TimeStripTabPopup<'static> {
        TimeStripTabPopup::new(Rc::new(RefCell::new(vec!["7 1 0".parse().unwrap()])))
    }

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn a_valid_assignment_keeps_its_original_time_and_input_until_confirmed() {
        let mut popup = popup();
        let selected = timestamp(2, 100, 12);
        popup.open(selected.clone());
        assert!(popup.handle_key_event(key(KeyCode::Char('7'))).is_none());
        for _ in 0..2 {
            assert_eq!(popup.handle_key_event(key(KeyCode::Enter)), Some((selected.time, 7)));
            assert!(popup.is_visible());
            assert_eq!(popup.input.lines()[0], "7");
        }
        popup.close();
        assert!(!popup.is_visible());
        popup.open(timestamp(3, 0, 7));
        assert!(popup.input.is_empty());
        assert!(popup.handle_key_event(key(KeyCode::Enter)).is_none());
    }

    #[test]
    fn escape_clears_invalid_input_before_closing_without_submitting_an_assignment() {
        for number in ['7', '9'] {
            let mut popup = popup();
            popup.open(timestamp(1, 0, 7));
            popup.handle_key_event(key(KeyCode::Char(number)));
            popup.handle_key_event(key(KeyCode::Esc));
            assert!(popup.is_visible());
            assert!(popup.input.is_empty());
            assert!(popup.handle_key_event(key(KeyCode::Enter)).is_none());
            popup.handle_key_event(key(KeyCode::Esc));
            assert!(!popup.is_visible());
        }
    }

    #[test]
    fn refresh_updates_the_selected_row_revalidates_heats_and_closes_a_missing_row() {
        let mut popup = popup();
        popup.open(timestamp(1, 0, 7));
        popup.handle_key_event(key(KeyCode::Char('7')));
        popup.update_timestamp(Some(timestamp(1, 0, 12)));
        assert_eq!(popup.timestamp.as_ref().unwrap().heat_nr(), Some(12));
        assert_eq!(popup.input.lines()[0], "7");
        assert!(popup.validate().is_some());
        popup.heats.borrow_mut().clear();
        assert!(popup.handle_key_event(key(KeyCode::Enter)).is_none());
        popup.update_timestamp(None);
        assert!(!popup.is_visible());
    }
}
