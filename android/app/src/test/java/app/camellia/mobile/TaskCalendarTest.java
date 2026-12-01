package app.camellia.mobile;

import org.json.JSONObject;
import org.junit.Test;
import java.time.Instant;
import java.time.ZoneId;
import static org.junit.Assert.*;

public class TaskCalendarTest {
    private static final Instant NOW = Instant.parse("2026-11-30T05:00:00Z");

    @Test public void pausedDailySchedulePreservesTimeZoneAndStopsAtTheEarlierLimit() throws Exception {
        JSONObject task = new JSONObject().put("status", "paused").put("instruction", "陪小鼠玩\n周一、周三和周五也给小猫刷牙")
            .put("runs", 2).put("maxRuns", 6).put("expiresAt", Instant.parse("2026-12-02T12:00:00Z").toEpochMilli())
            .put("schedule", new JSONObject().put("type", "daily").put("time", "20:00").put("timeZone", "Asia/Hong_Kong"));
        TaskCalendar.Draft draft = TaskCalendar.draft(task, NOW);
        assertEquals("陪小鼠玩", draft.title());
        assertEquals(task.getString("instruction"), draft.notes());
        assertEquals(Instant.parse("2026-11-30T12:00:00Z"), draft.start());
        assertEquals(ZoneId.of("Asia/Hong_Kong"), draft.zone());
        assertEquals(Instant.parse("2026-12-01T12:00:00Z"), draft.repeatUntil());
        task.put("maxRuns", 3);
        assertNull(TaskCalendar.draft(task, NOW).repeatUntil());
        task.put("maxRuns", 2);
        assertNull(TaskCalendar.draft(task, NOW));
    }

    @Test public void dailyScheduleSkipsMissingLocalMinutesAndHonorsFutureHostCheck() throws Exception {
        JSONObject task = new JSONObject().put("status", "scheduled").put("instruction", "Check logs")
            .put("maxRuns", 2).put("nextRunAt", Instant.parse("2026-03-09T06:30:00Z").toEpochMilli())
            .put("schedule", new JSONObject().put("type", "daily").put("time", "02:30").put("timeZone", "America/New_York"));
        Instant now = Instant.parse("2026-03-08T05:00:00Z");
        assertEquals(Instant.parse("2026-03-09T06:30:00Z"), TaskCalendar.draft(task, now).start());
        task.put("nextRunAt", Instant.parse("2026-03-10T06:30:00Z").toEpochMilli());
        assertEquals(Instant.parse("2026-03-10T06:30:00Z"), TaskCalendar.draft(task, now).start());
    }

    @Test public void pausedOneTimeExportUsesItsSavedInstantAndIntervalsOnlyUseTheNextCheck() throws Exception {
        JSONObject task = new JSONObject().put("status", "paused").put("instruction", "带上代金券")
            .put("schedule", new JSONObject().put("type", "once").put("at", "2026-12-01T12:00:00.000Z"));
        Instant when = Instant.parse("2026-12-01T12:00:00Z");
        TaskCalendar.Draft once = TaskCalendar.draft(task, NOW);
        assertEquals(when, once.start());
        assertFalse(once.nextCheckOnly());
        assertNull(once.repeatUntil());
        assertNull(TaskCalendar.draft(task, when));

        task.remove("schedule");
        assertNull(TaskCalendar.draft(task, NOW));
        task.put("status", "scheduled").put("intervalMinutes", 10).put("nextRunAt", when.toEpochMilli());
        assertTrue(TaskCalendar.draft(task, NOW).nextCheckOnly());
        task.put("status", "cancelled");
        assertNull(TaskCalendar.draft(task, NOW));
    }
}
