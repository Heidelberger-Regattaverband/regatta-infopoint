
Start timekeeper with default configuration:

```
cargo run --bin timekeeper -- --db-user=<DB_USER> --db-password=<DB_PASSWORD>
```

Use `--regatta-id=<ID>` to select the regatta for loading and persisting timestamps.
Without this option, the latest regatta is selected. The selected ID is logged when
the time strip loads. When running alongside the infoportal, select the same ID as
its `ACTIVE_REGATTA_ID` override.

The terminal displays the latest 50 persisted timestamps, oldest first within that
page. It no longer accumulates an in-memory session history in `TimeStrip`.
The app reloads its display page after a successful capture, edit, or delete;
press **r** to refresh timestamps and open heats manually. Rendering and row
navigation never query the database.

Refresh preserves selection by exact timestamp. If the selected row is deleted
or leaves the latest page, selection is cleared and its popup closes. Failed
reads keep the last displayed page; failed writes are logged without changing
displayed rows. A successful write followed by a failed refresh can leave the
display stale until **r** succeeds. Database errors appear in the logs tab.

Start/Finish event times are recorded before entering the input queue, so earlier
database writes or refreshes do not shift the recorded capture time. Heat input
is checked against the current open heats on Enter and is retained if saving fails.
