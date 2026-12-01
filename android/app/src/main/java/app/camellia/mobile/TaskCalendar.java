package app.camellia.mobile;

import android.content.ContentProviderOperation;
import android.content.ContentResolver;
import android.provider.CalendarContract;
import android.provider.CalendarContract.Calendars;
import android.provider.CalendarContract.Events;
import android.provider.CalendarContract.Reminders;
import org.json.JSONObject;
import java.time.DateTimeException;
import java.time.Instant;
import java.time.LocalTime;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;

final class TaskCalendar {
    private static final DateTimeFormatter UNTIL = DateTimeFormatter.ofPattern("uuuuMMdd'T'HHmmss'Z'", Locale.ROOT)
        .withZone(ZoneOffset.UTC);

    record Draft(String title, String notes, Instant start, ZoneId zone, Instant repeatUntil, boolean nextCheckOnly) {}
    record Destination(long id, String label, boolean alertAllowed) {}

    static Draft draft(JSONObject task, Instant now) {
        String status = task.optString("status");
        if (!status.equals("scheduled") && !status.equals("running") && !status.equals("paused")) return null;
        int remaining = task.optInt("maxRuns", 1) - task.optInt("runs");
        if (remaining <= 0 || task.optString("pauseReason").equals("invalid-settings")) return null;
        String notes = task.optString("instruction").trim();
        if (notes.isEmpty()) return null;
        String title = notes.split("\\R", 2)[0].trim();
        if (title.codePointCount(0, title.length()) > 80) title = title.substring(0, title.offsetByCodePoints(0, 80)) + "…";

        JSONObject schedule = task.optJSONObject("schedule");
        String type = schedule == null ? "interval" : schedule.optString("type");
        Instant deadline = Instant.ofEpochMilli(task.optLong("expiresAt", Long.MAX_VALUE));
        Instant next = Instant.ofEpochMilli(task.optLong("nextRunAt"));
        try {
            if (type.equals("daily")) {
                ZoneId zone = ZoneId.of(schedule.optString("timeZone"));
                LocalTime time = LocalTime.parse(schedule.optString("time"));
                var rules = zone.getRules();
                var date = now.atZone(zone).toLocalDate();
                Instant first = null, last = null;
                // Daily tasks have at most a one-year lifetime. Use the first future
                // offset in a fold and skip wall times that disappear in a DST gap.
                for (int day = 0; day <= 366 && remaining > 0; day++, date = date.plusDays(1)) {
                    if (!date.atStartOfDay(zone).toInstant().isBefore(deadline)) break;
                    var local = date.atTime(time);
                    for (ZoneOffset offset : rules.getValidOffsets(local)) {
                        Instant candidate = local.toInstant(offset);
                        if (!candidate.isAfter(now) || candidate.isBefore(next) || !candidate.isBefore(deadline)) continue;
                        if (first == null) first = candidate;
                        last = candidate;
                        remaining--;
                        break;
                    }
                }
                return first == null ? null : new Draft(title, notes, first, zone, first.equals(last) ? null : last, false);
            }
            boolean interval = type.equals("interval");
            if (!interval && !type.equals("once")) return null;
            Instant start = interval ? next : Instant.parse(schedule.optString("at"));
            return start.isAfter(now) && start.isBefore(deadline)
                ? new Draft(title, notes, start, ZoneId.systemDefault(), null, interval) : null;
        } catch (DateTimeException error) {
            return null;
        }
    }

    static List<Destination> destinations(ContentResolver resolver) {
        List<Destination> calendars = new ArrayList<>();
        String[] columns = {Calendars._ID, Calendars.CALENDAR_DISPLAY_NAME, Calendars.ACCOUNT_NAME,
            Calendars.MAX_REMINDERS, Calendars.ALLOWED_REMINDERS};
        try (var cursor = resolver.query(Calendars.CONTENT_URI, columns,
                Calendars.CALENDAR_ACCESS_LEVEL + " >= ? AND " + Calendars.SYNC_EVENTS + " = 1 AND " + Calendars.VISIBLE + " = 1",
                new String[]{String.valueOf(Calendars.CAL_ACCESS_CONTRIBUTOR)}, Calendars.CALENDAR_DISPLAY_NAME)) {
            while (cursor != null && cursor.moveToNext()) {
                String name = cursor.getString(1), account = cursor.getString(2), methods = cursor.getString(4);
                String label = name == null || name.trim().isEmpty() ? account : name;
                if (account != null && !account.trim().isEmpty() && !account.equals(label)) label += " · " + account;
                if (label == null || label.trim().isEmpty()) continue;
                boolean alertAllowed = cursor.getInt(3) > 0 && (methods == null || methods.isEmpty()
                    || Arrays.asList(methods.split(",")).contains(String.valueOf(Reminders.METHOD_ALERT)));
                calendars.add(new Destination(cursor.getLong(0), label, alertAllowed));
            }
        }
        return calendars;
    }

    static void save(ContentResolver resolver, Draft draft, Destination calendar) throws Exception {
        var event = ContentProviderOperation.newInsert(Events.CONTENT_URI)
            .withValue(Events.CALENDAR_ID, calendar.id())
            .withValue(Events.TITLE, draft.title())
            .withValue(Events.DESCRIPTION, draft.notes())
            .withValue(Events.DTSTART, draft.start().toEpochMilli())
            .withValue(Events.EVENT_TIMEZONE, draft.zone().getId());
        if (draft.repeatUntil() == null) {
            event.withValue(Events.DTEND, draft.start().plusSeconds(15 * 60).toEpochMilli());
        } else {
            event.withValue(Events.DURATION, "PT15M")
                .withValue(Events.RRULE, "FREQ=DAILY;UNTIL=" + UNTIL.format(draft.repeatUntil()));
        }
        var operations = new ArrayList<ContentProviderOperation>();
        operations.add(event.build());
        if (calendar.alertAllowed()) {
            operations.add(ContentProviderOperation.newInsert(Reminders.CONTENT_URI)
                .withValueBackReference(Reminders.EVENT_ID, 0)
                .withValue(Reminders.MINUTES, 0)
                .withValue(Reminders.METHOD, Reminders.METHOD_ALERT).build());
        }
        resolver.applyBatch(CalendarContract.AUTHORITY, operations);
    }
}
