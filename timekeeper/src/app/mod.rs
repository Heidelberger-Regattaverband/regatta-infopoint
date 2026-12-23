mod heats_tab;
mod logs_tab;
mod selected_tab;
mod timestrip_popup;
mod timestrip_tab;
mod utils;

use self::heats_tab::HeatsTab;
use self::logs_tab::LogsTab;
use crate::app::selected_tab::SelectedTab;
use crate::app::timestrip_popup::TimeStripTabPopup;
use crate::app::timestrip_tab::TimeStripTab;
use crate::args::Args;
use crate::error::TimekeeperErr;
use ::aquarius::client::AquariusClient;
use ::aquarius::error::AquariusErr;
use ::aquarius::event::AquariusEvent;
use ::aquarius::messages::EventHeatChanged;
use ::aquarius::messages::Heat;
use ::chrono::DateTime;
use ::chrono::Utc;
use ::clap::Parser;
use ::db::aquarius::model::Regatta;
use ::db::error::DbError;
use ::db::tiberius::TiberiusPool;
use ::db::tiberius_client::AuthMethod;
use ::db::tiberius_client::Config;
use ::db::tiberius_client::EncryptionLevel;
use ::db::timekeeper::Split;
use ::db::timekeeper::TimeStrip;
use ::db::timekeeper::Timestamp;
use ::ratatui::DefaultTerminal;
use ::ratatui::crossterm::event;
use ::ratatui::crossterm::event::Event;
use ::ratatui::crossterm::event::KeyCode;
use ::ratatui::crossterm::event::KeyEvent;
use ::ratatui::crossterm::event::KeyEventKind;
use ::ratatui::layout::Constraint;
use ::ratatui::layout::Constraint::Length;
use ::ratatui::layout::Constraint::Min;
use ::ratatui::layout::Flex;
use ::ratatui::layout::Layout;
use ::ratatui::layout::Rect;
use ::ratatui::style::Stylize;
use ::ratatui::text::Line;
use ::ratatui::widgets::Clear;
use ::ratatui::widgets::Tabs;
use ::std::cell::RefCell;
use ::std::future::Future;
use ::std::rc::Rc;
use ::std::sync::Arc;
use ::std::sync::mpsc;
use ::std::sync::mpsc::Receiver;
use ::std::sync::mpsc::Sender;
use ::std::thread;
use ::std::time::Duration;
use ::strum::IntoEnumIterator;
use ::tracing::debug;
use ::tracing::info;
use ::tracing::warn;

pub struct App<'a> {
    // application state
    state: AppState,
    selected_tab: SelectedTab,
    operation_error: Option<String>,

    // event receiver
    app_event_receiver: Receiver<AppEvent>,

    // UI components
    heats_tab: HeatsTab,
    time_strip_tab: TimeStripTab,
    time_strip_popup: TimeStripTabPopup<'a>,
    logs_tab: LogsTab,

    // shared context
    client: Rc<RefCell<AquariusClient>>,
    heats: Rc<RefCell<Vec<Heat>>>,
    time_strip: TimeStrip,
}

impl App<'_> {
    pub(crate) async fn new() -> Result<Self, TimekeeperErr> {
        let args = Args::parse();

        let db_config = Self::get_db_config(&args);
        let pool = Arc::new(
            TiberiusPool::new(
                db_config,
                1,
                1,
                Duration::from_secs(u64::from(args.db_connection_timeout)),
            )
            .await?,
        );
        let regatta_id = match args.regatta_id {
            Some(id) => id,
            None => {
                let mut client = pool.get().await?;
                Regatta::query_active_regatta(&mut client).await?.id
            }
        };
        let time_strip = TimeStrip::new(regatta_id, pool);
        let timestamps = time_strip.page(None).await?.time_stamps;
        info!(regatta_id, rows = timestamps.len(), "Loaded timekeeping page");

        let (aquarius_event_sender, aquarius_event_receiver) = mpsc::channel();
        let (app_event_sender, app_event_receiver) = mpsc::channel();
        let app_event_sender_clone = app_event_sender.clone();

        let client: AquariusClient =
            AquariusClient::new(&args.host, args.port, args.timeout, aquarius_event_sender.clone())?;
        thread::spawn(move || input_thread(app_event_sender_clone));
        thread::spawn(move || receive_aquarius_events(aquarius_event_receiver, app_event_sender));

        // shared context
        let client_rc = Rc::new(RefCell::new(client));
        let heats = Rc::new(RefCell::new(Vec::new()));

        Ok(Self {
            state: AppState::Running,
            selected_tab: SelectedTab::Heats,
            operation_error: None,
            // tabs
            heats_tab: HeatsTab::new(heats.clone()),
            time_strip_tab: TimeStripTab::new(timestamps),
            time_strip_popup: TimeStripTabPopup::new(heats.clone()),
            logs_tab: LogsTab::default(),
            // shared context
            client: client_rc,
            app_event_receiver,
            heats,
            time_strip,
        })
    }

    pub(crate) async fn start(mut self, terminal: &mut DefaultTerminal) -> Result<(), AquariusErr> {
        // main loop, runs until the user quits the application by pressing 'q'
        while self.state == AppState::Running {
            let event = self.app_event_receiver.recv()?;
            match event {
                AppEvent::UI { event, time } => {
                    if let Err(err) = self.handle_ui_event(event, time).await {
                        warn!(?err, %time, "Timekeeping operation failed");
                        self.operation_error = Some(format!("Operation failed: {err}"));
                    }
                }
                AppEvent::Aquarius(AquariusEvent::HeatListChanged(event)) => self.handle_aquarius_event(event),
                AppEvent::Aquarius(AquariusEvent::Client(connected)) => self.handle_client_event(connected),
            }
            self.draw(terminal)?;
        }
        Ok(())
    }

    fn draw(&mut self, terminal: &mut DefaultTerminal) -> Result<(), AquariusErr> {
        terminal.draw(|frame| {
            let status = operation_status(self.time_strip_tab.pending_count(), self.operation_error.as_deref());
            // vertical layout: header, inner area, footer
            let [header_area, inner_area, footer_area] = Layout::vertical([
                Constraint::Length(1),
                Constraint::Min(0),
                Constraint::Length(if status.is_some() { 2 } else { 1 }),
            ])
            .areas(frame.area());
            // horizontal header layout: tabs, title
            let [tabs_area, title_area] = Layout::horizontal([Min(0), Length(20)]).areas(header_area);

            // render tabs header and title
            frame.render_widget("Aquarius Zeitmessung".bold(), title_area);
            let titles = SelectedTab::iter().map(SelectedTab::title);

            // render the selected tab
            frame.render_widget(Tabs::new(titles).select(self.selected_tab as usize), tabs_area);
            match self.selected_tab {
                SelectedTab::Heats => frame.render_widget(&mut self.heats_tab, inner_area),
                SelectedTab::TimeStrip => {
                    frame.render_widget(&mut self.time_strip_tab, inner_area);
                    if self.time_strip_popup.is_visible() {
                        let popup_area = popup_area(inner_area, 50, 20);
                        frame.render_widget(Clear, popup_area); // this clears out the background
                        frame.render_widget(&mut self.time_strip_popup, popup_area);
                    }
                }
                SelectedTab::Logs => frame.render_widget(&mut self.logs_tab, inner_area),
            };

            // render footer
            let shortcuts_area = if let Some(status) = status {
                let [status_area, shortcuts_area] = Layout::vertical([Length(1), Length(1)]).areas(footer_area);
                frame.render_widget(status, status_area);
                shortcuts_area
            } else {
                footer_area
            };
            frame.render_widget(
                Line::raw("◄ ► / tab | + start | space finish | r refresh | s retry selected | q quit").centered(),
                shortcuts_area,
            );
        })?;
        Ok(())
    }

    fn handle_client_event(&mut self, connected: bool) {
        if !connected {
            self.heats.borrow_mut().clear();
        } else {
            self.read_open_heats();
        }
    }

    async fn handle_ui_event(&mut self, event: Event, time: DateTime<Utc>) -> Result<(), TimekeeperErr> {
        match event {
            Event::Key(key_event) if key_event.kind == KeyEventKind::Press => match key_event.code {
                KeyCode::Tab => self.selected_tab = self.selected_tab.next(),
                KeyCode::Right => self.selected_tab = self.selected_tab.next(),
                KeyCode::Left => self.selected_tab = self.selected_tab.previous(),
                KeyCode::Char('q') => {
                    if !self.state.quit_when_saved(self.time_strip_tab.pending_count()) {
                        self.operation_error =
                            Some("Save pending captures first (s), or Q to discard them and quit".to_owned());
                    }
                }
                KeyCode::Char('Q') => self.state = AppState::Quitting,
                KeyCode::Char('+') => {
                    self.capture_timestamp(time, Split::Start).await?;
                }
                KeyCode::Char(' ') => {
                    self.capture_timestamp(time, Split::Finish).await?;
                }
                KeyCode::Char('r') => {
                    self.read_open_heats();
                    self.refresh_timestrip().await?;
                }
                _ => match self.selected_tab {
                    SelectedTab::Heats => self.heats_tab.handle_key_event(key_event),
                    SelectedTab::TimeStrip => {
                        self.handle_timestrip_key(key_event).await?;
                    }
                    SelectedTab::Logs => self.logs_tab.handle_key_event(key_event),
                },
            },
            Event::Mouse(mouse) => {
                debug!("Mouse event: {mouse:?}");
            }
            _ => {}
        }
        Ok(())
    }

    async fn capture_timestamp(&mut self, time: DateTime<Utc>, split: Split) -> Result<(), TimekeeperErr> {
        let capture = Timestamp::from_time(time, split.clone());
        retain_capture_until_saved(
            &mut self.time_strip_tab,
            capture,
            self.time_strip.persist_timestamp(split, Some(time)),
        )
        .await?;
        self.refresh_timestrip().await?;
        Ok(())
    }

    async fn retry_capture(&mut self, capture: Timestamp) -> Result<(), TimekeeperErr> {
        let time = capture.time;
        let split = capture.split().clone();
        retain_capture_until_saved(
            &mut self.time_strip_tab,
            capture,
            self.time_strip.retry_persist(time, split),
        )
        .await?;
        self.refresh_timestrip().await?;
        Ok(())
    }

    async fn handle_timestrip_key(&mut self, key: KeyEvent) -> Result<(), TimekeeperErr> {
        if self.time_strip_popup.is_visible() {
            if let Some((time, heat_nr)) = self.time_strip_popup.handle_key_event(key) {
                let timestamp = self.time_strip.update_heat(&time, heat_nr).await?;
                self.time_strip_popup.close();
                if let Err(err) = self.client.borrow().send_time(&timestamp, None) {
                    warn!(?err, "Heat assignment saved, but sending the time to Aquarius failed");
                }
                self.refresh_timestrip().await?;
            }
        } else {
            match key.code {
                KeyCode::Enter => {
                    if let Some(timestamp) = self.time_strip_tab.selected_timestamp() {
                        if !timestamp.is_persisted() {
                            return Err(DbError::Custom(
                                "Save this capture first (s) before assigning a heat".to_owned(),
                            )
                            .into());
                        }
                        self.time_strip_popup.open(timestamp.clone());
                    }
                }
                KeyCode::Delete => {
                    if let Some(timestamp) = self.time_strip_tab.selected_timestamp() {
                        if !timestamp.is_persisted() {
                            return Err(DbError::Custom(
                                "Unconfirmed captures cannot be deleted; retry saving with s".to_owned(),
                            )
                            .into());
                        }
                        let time = timestamp.time;
                        self.time_strip.delete_persisted(&time).await?;
                        self.refresh_timestrip().await?;
                    }
                }
                KeyCode::Char('s') => {
                    if let Some(capture) = self
                        .time_strip_tab
                        .selected_timestamp()
                        .filter(|timestamp| !timestamp.is_persisted())
                        .cloned()
                    {
                        self.retry_capture(capture).await?;
                    }
                }
                _ => self.time_strip_tab.handle_key_event(key),
            }
        }
        Ok(())
    }

    /// Replace the displayed page only after a successful read; failures keep the last page usable.
    async fn refresh_timestrip(&mut self) -> Result<(), DbError> {
        let page = self.time_strip.page(None).await?;
        self.time_strip_tab.replace_timestamps(page.time_stamps);
        if self.time_strip_popup.is_visible() {
            self.time_strip_popup
                .update_timestamp(self.time_strip_tab.selected_timestamp().cloned());
        }
        self.operation_error = None;
        Ok(())
    }

    fn handle_aquarius_event(&mut self, event: EventHeatChanged) {
        let mut heats = self.heats.borrow_mut();
        match event.opened {
            true => {
                heats.push(event.heat);
                heats.sort_by_key(|a| a.number);
            }
            false => {
                let index = heats.iter().position(|heat| heat.id == event.heat.id);
                if let Some(index) = index {
                    heats.remove(index);
                }
            }
        }
    }

    fn read_open_heats(&mut self) {
        match self.client.borrow_mut().read_open_heats() {
            Ok(open_heats) => {
                let mut heats = self.heats.borrow_mut();
                open_heats.iter().for_each(|heat| {
                    if !heats.contains(heat) {
                        heats.push(heat.clone());
                    }
                });
                heats.sort_by_key(|a| a.number);
            }
            Err(err) => warn!("Error reading open heats: {err}"),
        };
    }

    /// Create a Tiberius Config from the command line arguments
    fn get_db_config(args: &Args) -> Config {
        let mut config = Config::new();
        config.host(&args.db_host);
        config.port(args.db_port);
        config.database(&args.db_name);
        config.authentication(AuthMethod::sql_server(&args.db_user, &args.db_password));
        config.encryption(EncryptionLevel::NotSupported);
        config
    }
}

/// Keep UI-owned original captures through failure or lost acknowledgements; retries are caller-initiated.
async fn retain_capture_until_saved(
    tab: &mut TimeStripTab,
    capture: Timestamp,
    save: impl Future<Output = Result<Timestamp, DbError>>,
) -> Result<(), DbError> {
    tab.remember_capture(capture);
    tab.confirm_capture(save.await?);
    Ok(())
}

fn operation_status(pending: usize, error: Option<&str>) -> Option<Line<'static>> {
    let mut message = if pending > 0 {
        format!("{pending} NOT SAVED | Timestrip: s retry selected | Q discard/quit")
    } else {
        error?.to_owned()
    };
    if pending > 0
        && let Some(error) = error
    {
        message.push_str(" | ");
        message.push_str(error);
    }
    Some(Line::raw(message).red().bold())
}

/// helper function to create a centered rect using up certain percentage of the available rect `r`
fn popup_area(area: Rect, percent_x: u16, percent_y: u16) -> Rect {
    let vertical = Layout::vertical([Constraint::Percentage(percent_y)]).flex(Flex::Center);
    let horizontal = Layout::horizontal([Constraint::Percentage(percent_x)]).flex(Flex::Center);
    let [area] = vertical.areas(area);
    let [area] = horizontal.areas(area);
    area
}

fn input_thread(sender: Sender<AppEvent>) {
    while let Ok(event) = event::read() {
        // Record before queuing; database writes/refreshes must not move capture times.
        let time = Utc::now();
        sender.send(AppEvent::UI { event, time }).unwrap();
    }
}

fn receive_aquarius_events(receiver: Receiver<AquariusEvent>, sender: Sender<AppEvent>) {
    while let Ok(event) = receiver.recv() {
        debug!("Received AquariusEvent: {:?}", event);
        sender.send(AppEvent::Aquarius(event)).unwrap();
    }
}

/// The application's state (running or quitting)   
#[derive(Default, PartialEq, Eq)]
enum AppState {
    /// The application is running
    #[default]
    Running,
    /// The application is quitting
    Quitting,
}

impl AppState {
    fn quit_when_saved(&mut self, pending: usize) -> bool {
        if pending > 0 {
            return false;
        }
        *self = Self::Quitting;
        true
    }
}

pub(crate) enum AppEvent {
    /// An UI event
    UI {
        event: Event,
        time: DateTime<Utc>,
    },

    Aquarius(AquariusEvent),
}

#[cfg(test)]
mod tests {
    use super::AppState;
    use super::operation_status;
    use super::retain_capture_until_saved;
    use crate::app::timestrip_tab::TimeStripTab;
    use ::chrono::DateTime;
    use ::db::error::DbError;
    use ::db::tiberius_client::ColumnType;
    use ::db::tiberius_client::IntoSql;
    use ::db::tiberius_client::Row;
    use ::db::timekeeper::Split;
    use ::db::timekeeper::Timestamp;
    use ::ratatui::buffer::Buffer;
    use ::ratatui::crossterm::event::KeyCode;
    use ::ratatui::crossterm::event::KeyEvent;
    use ::ratatui::crossterm::event::KeyModifiers;
    use ::ratatui::layout::Rect;
    use ::ratatui::widgets::Widget;
    use ::std::future::pending;
    use ::std::time::Duration;
    use ::tokio::time::timeout;

    pub(super) fn timestamp(seconds: i64, nanos: u32, heat_nr: i16) -> Timestamp {
        timestamp_with_split(seconds, nanos, heat_nr, Split::Start)
    }

    pub(super) fn timestamp_with_split(seconds: i64, nanos: u32, heat_nr: i16, split: Split) -> Timestamp {
        let time = DateTime::from_timestamp(seconds, nanos).unwrap();
        let row = Row::builder()
            .column("timestamp", ColumnType::Datetime2, time.naive_utc().into_sql())
            .column("splitNr", ColumnType::Int1, u8::from(&split).into_sql())
            .column("heatNr", ColumnType::Int2, heat_nr.into_sql())
            .column("bib", ColumnType::Int2, 256_i16.into_sql())
            .build();
        Timestamp::from(&row)
    }

    #[tokio::test]
    async fn failed_captures_keep_original_time_and_split_until_explicit_duplicate_safe_retry() {
        for split in [Split::Start, Split::Finish] {
            for acknowledgement_lost in [false, true] {
                let time = DateTime::from_timestamp(100, 123_456_789).unwrap();
                let capture = Timestamp::from_time(time, split.clone());
                let saved = timestamp_with_split(100, 123_456_700, 7, split.clone());
                let mut tab = TimeStripTab::new(Vec::new());
                let mut database_row = None;
                let mut inserts = 0;
                for _ in 0..2 {
                    let failed_save = async {
                        if acknowledgement_lost && database_row.is_none() {
                            database_row = Some(saved.clone());
                            inserts += 1;
                        }
                        Err(DbError::Custom("Synthetic save failure".to_owned()))
                    };
                    assert!(
                        retain_capture_until_saved(&mut tab, capture.clone(), failed_save)
                            .await
                            .is_err()
                    );
                    assert_eq!(tab.pending_count(), 1);
                }
                tab.handle_key_event(KeyEvent::new(KeyCode::Home, KeyModifiers::NONE));
                let pending = tab.selected_timestamp().unwrap();
                assert_eq!(pending.time, time);
                assert_eq!(pending.split(), &split);
                assert!(!pending.is_persisted());
                for _ in 0..2 {
                    let explicit_retry = async {
                        if database_row.is_none() {
                            database_row = Some(saved.clone());
                            inserts += 1;
                        }
                        Ok(database_row.as_ref().unwrap().clone())
                    };
                    retain_capture_until_saved(&mut tab, capture.clone(), explicit_retry)
                        .await
                        .unwrap();
                    assert_eq!(tab.pending_count(), 0);
                }
                assert_eq!(inserts, 1);
                let current = tab.selected_timestamp().unwrap();
                assert_eq!(current.time, saved.time);
                assert_eq!(current.split(), &split);
                assert!(current.is_persisted());
                assert_eq!(current.heat_nr(), Some(7));
                assert_eq!(current.bib(), Some(256));
                let mut buffer = Buffer::empty(Rect::new(0, 0, 80, 8));
                (&mut tab).render(buffer.area, &mut buffer);
                let text = buffer.content.iter().map(|cell| cell.symbol()).collect::<String>();
                assert_eq!(text.matches("00:01:40.123").count(), 1);
            }
        }
    }

    #[tokio::test]
    async fn cancelled_save_keeps_the_capture_available_for_manual_recovery() {
        let capture = Timestamp::from_time(DateTime::from_timestamp(100, 100).unwrap(), Split::Finish);
        let mut tab = TimeStripTab::new(Vec::new());
        assert!(
            timeout(
                Duration::from_millis(5),
                retain_capture_until_saved(&mut tab, capture.clone(), pending())
            )
            .await
            .is_err()
        );
        assert_eq!(tab.pending_count(), 1);
        tab.handle_key_event(KeyEvent::new(KeyCode::Home, KeyModifiers::NONE));
        assert_eq!(tab.selected_timestamp().unwrap().time, capture.time);
        assert!(!tab.selected_timestamp().unwrap().is_persisted());
    }

    #[test]
    fn unsaved_captures_and_operation_errors_have_a_visible_footer_status() {
        assert!(operation_status(0, None).is_none());
        let mut buffer = Buffer::empty(Rect::new(0, 0, 160, 1));
        operation_status(1, Some("Synthetic save failure"))
            .unwrap()
            .render(buffer.area, &mut buffer);
        let text = buffer.content.iter().map(|cell| cell.symbol()).collect::<String>();
        assert!(text.starts_with("1 NOT SAVED"));
        assert!(text.contains("s retry"));
        assert!(text.contains("Synthetic save failure"));
        assert!(operation_status(0, Some("Refresh failed")).is_some());
    }

    #[test]
    fn normal_quit_keeps_the_session_running_until_pending_captures_are_saved() {
        let mut state = AppState::Running;
        assert!(!state.quit_when_saved(1));
        assert!(matches!(state, AppState::Running));
        assert!(state.quit_when_saved(0));
        assert!(matches!(state, AppState::Quitting));
    }
}
