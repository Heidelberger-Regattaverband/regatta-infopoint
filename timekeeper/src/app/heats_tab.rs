use crate::app::utils::HIGHLIGHT_SYMBOL;
use crate::app::utils::block;
use ::aquarius::messages::Heat;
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
use ::std::cell::RefCell;
use ::std::rc::Rc;

pub(crate) struct HeatsTab {
    state: ListState,

    // shared context
    heats: Rc<RefCell<Vec<Heat>>>,
}

impl Widget for &mut HeatsTab {
    fn render(self, area: Rect, buf: &mut Buffer) {
        let binding = self.heats.borrow();
        let items: Vec<ListItem> = binding.iter().map(heat_to_list_item).collect();

        // Create a List from all list items and highlight the currently selected one
        let list = List::new(items)
            .block(block())
            .highlight_symbol(HIGHLIGHT_SYMBOL)
            .highlight_spacing(HighlightSpacing::Always);

        StatefulWidget::render(list, area, buf, &mut self.state);
    }
}

impl HeatsTab {
    pub(crate) fn new(heats: Rc<RefCell<Vec<Heat>>>) -> Self {
        Self {
            heats,
            state: ListState::default(),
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
}

fn heat_to_list_item(heat: &Heat) -> ListItem<'_> {
    let boats = heat
        .boats
        .clone()
        .or_else(|| Some(Vec::new()))
        .unwrap()
        .iter()
        .map(|boat| format!("{:2}: {}", boat.bib, boat.club))
        .collect::<Vec<String>>()
        .join("\n       ");
    ListItem::new(format!("#{:3} - {boats}\n\n", heat.number))
}
