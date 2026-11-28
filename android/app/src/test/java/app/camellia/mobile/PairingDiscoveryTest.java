package app.camellia.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;

import org.junit.Test;

public class PairingDiscoveryTest {
    private static TailnetDiscovery.Candidate tailnet(String id, String name) {
        return new TailnetDiscovery.Candidate(id, name, "http://100.64.0.2:43127", "node-" + id,
            "user-1", "host-" + id, "windows", "owner", "", "");
    }

    private static LanDiscovery.Service lan(String id, String name, boolean joinable) {
        return new LanDiscovery.Service("svc-" + id, id, name, "https://192.168.3.8:43127",
            "a".repeat(64), joinable);
    }

    @Test public void oneComputerAppearsOnceWithBothPaths() {
        List<PairingDiscovery.Row> rows = PairingDiscovery.merge(
            List.of(tailnet("computer-1", "HP")),
            List.of(lan("computer-1", "HP", true)),
            Collections.emptySet());
        assertEquals(1, rows.size());
        PairingDiscovery.Row row = rows.get(0);
        assertEquals("computer-1", row.computerId);
        assertEquals("HP", row.name);
        assertTrue(row.hasTailnet());
        assertTrue(row.hasLan());
    }

    @Test public void transportOnlyCandidatesStillAppear() {
        List<PairingDiscovery.Row> rows = PairingDiscovery.merge(
            List.of(tailnet("computer-1", "HP")),
            List.of(lan("computer-2", "ROG", true)),
            Collections.emptySet());
        assertEquals(2, rows.size());
        assertEquals("HP", rows.get(0).name);
        assertEquals("ROG", rows.get(1).name);
        assertTrue(rows.get(0).hasTailnet());
        assertTrue(rows.get(1).hasLan());
    }

    @Test public void pairedComputersAreMarkedNotDropped() {
        List<PairingDiscovery.Row> rows = PairingDiscovery.merge(
            List.of(tailnet("computer-1", "HP")),
            List.of(lan("computer-1", "HP", true)),
            new LinkedHashSet<>(List.of("computer-1")));
        assertEquals(1, rows.size());
        assertTrue(rows.get(0).paired);
    }

    @Test public void lanNameSuppliesFallbackWhenTailnetNameIsEmpty() {
        List<PairingDiscovery.Row> rows = PairingDiscovery.merge(
            List.of(new TailnetDiscovery.Candidate("computer-1", "", "http://100.64.0.2:43127", "node",
                "user", "host", "windows", "owner", "", "")),
            List.of(lan("computer-1", "HP", true)),
            Collections.emptySet());
        assertNotNull(rows.get(0).name);
        assertEquals("HP", rows.get(0).name);
    }
}
