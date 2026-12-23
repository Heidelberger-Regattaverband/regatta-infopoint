Start timekeeper with default configuration:

```
cargo run --bin timekeeper -- --db-user=<DB_USER> --db-password=<DB_PASSWORD>
```

Use `--db-connection-timeout=30` to set a 30-second deadline for each database TCP
connection and SQL Server handshake together. The default is 10 seconds; zero is
invalid. This CLI setting is independent of Infoportal's `DB_CONNECTION_TIMEOUT`
environment variable and the Aquarius `--timeout` setting (milliseconds).

Use `--regatta-id=<ID>` to select the regatta for loading and persisting timestamps.
Without this option, the latest regatta is selected. The selected ID is logged when
the time strip loads. When running alongside the infoportal, select the same ID as
its `ACTIVE_REGATTA_ID` override.

The terminal displays the latest 50 persisted timestamps, oldest first within that
page, followed by any unconfirmed captures. It no longer accumulates an in-memory
session history in `TimeStrip`.
The app reloads its display page after a successful capture, edit, or delete;
press **r** to refresh timestamps and open heats manually. Rendering and row
navigation never query the database.

Refresh preserves selection by exact timestamp. If the selected row is deleted
or leaves the latest page, selection is cleared and its popup closes. Failed
reads keep the last displayed page. Failed captures remain visible as **NOT SAVED**,
and their count/error is shown in the footer on every tab as well as in the logs.
In Timestrip, select an unconfirmed row (for example with **End**) and press **s**
to retry saving its original time and Start/Finish type. Retrying an already-saved
capture confirms it without inserting a duplicate or changing its assignments.
Retries are manual; **r** never sends missing captures, although a refresh can
confirm captures already present in the returned database page.

A successful write followed by a failed refresh can leave the display stale until
**r** succeeds; a saved capture is marked confirmed before that refresh. Unconfirmed
rows cannot be edited or deleted. The pending buffer belongs to the current terminal
session, not the database service or a disk file. Normal **q** refuses to quit with
pending captures; **Q** explicitly discards them and quits. Force-closing the process
also loses the buffer, so save pending captures or copy their times before closing.

Start/Finish event times are recorded before entering the input queue, so earlier
database writes or refreshes do not shift the recorded capture time. Heat input
is checked against the current open heats on Enter and is retained if saving fails.
