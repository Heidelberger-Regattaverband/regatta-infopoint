use ::aquarius::client::AquariusClient;
use ::aquarius::messages::Heat;
use ::db::timekeeper::TimeStrip;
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
    is_valid: bool,

    // shared context
    client: Rc<RefCell<AquariusClient>>,
    heats: Rc<RefCell<Vec<Heat>>>,
    time_strip: Rc<RefCell<TimeStrip>>,
    selected_time_stamp: Rc<RefCell<Option<Timestamp>>>,
    show_time_strip_popup: Rc<RefCell<bool>>,
}

impl Widget for &mut TimeStripTabPopup<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        let binding = self.selected_time_stamp.borrow_mut();
        let ts_split = binding.as_ref().unwrap().split();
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
    pub(crate) fn new(
        client: Rc<RefCell<AquariusClient>>,
        heats: Rc<RefCell<Vec<Heat>>>,
        time_strip: Rc<RefCell<TimeStrip>>,
        selected_time_stamp: Rc<RefCell<Option<Timestamp>>>,
        show_time_strip_popup: Rc<RefCell<bool>>,
    ) -> Self {
        Self {
            input: TextArea::default(),
            is_valid: false,
            client,
            heats,
            time_strip,
            selected_time_stamp,
            show_time_strip_popup,
        }
    }

    #[allow(clippy::await_holding_refcell_ref)]
    pub(crate) async fn handle_key_event(&mut self, event: KeyEvent) {
        match event.code {
            KeyCode::Esc => {
                if self.input.is_empty() {
                    *self.show_time_strip_popup.borrow_mut() = false;
                } else {
                    self.input.delete_line_by_head();
                }
            }
            KeyCode::Enter => {
                if self.is_valid {
                    let heat_nr = self.input.lines()[0].parse::<i16>().unwrap();
                    self.input.delete_line_by_head();
                    if let Some(timestamp) = self.selected_time_stamp.borrow().as_ref()
                        && let Ok(timestamp) = self.time_strip.borrow_mut().set_heat_nr(timestamp, heat_nr).await
                    {
                        *self.show_time_strip_popup.borrow_mut() = false;
                        self.client.borrow_mut().send_time(&timestamp, None).unwrap();
                    }
                    self.is_valid = false;
                }
            }
            _ => {
                let input: Input = event.into();
                if self.input.input(input) {
                    self.validate();
                }
            }
        }
    }

    fn validate(&mut self) {
        if let Ok(heat_nr) = self.input.lines()[0].parse::<i16>() {
            self.is_valid = self.heats.borrow().iter().any(|heat| heat.number == heat_nr);
        } else {
            self.is_valid = false;
        }
        if self.is_valid {
            self.input.set_style(Style::default().fg(Color::LightGreen));
        } else {
            self.input.set_style(Style::default().fg(Color::LightRed));
        }
    }
}
