package app.camellia.mobile;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * One row per computer, combining the two discovery transports.
 *
 * <p>The Tailnet probe and the LAN DNS-SD scan describe the same desktop with
 * different paths. Showing both rows lets a reader press "Connect" twice for
 * one machine and wonder which one is being paired. This class merges them by
 * the desktop's stable computer id; a candidate only present in one transport
 * still appears once.
 */
final class PairingDiscovery {
    static final class Row {
        final String computerId;
        final String name;
        final TailnetDiscovery.Candidate tailnet;
        final LanDiscovery.Service lan;
        final boolean paired;
        final boolean joinable;

        Row(String computerId, String name, TailnetDiscovery.Candidate tailnet, LanDiscovery.Service lan,
            boolean paired, boolean joinable) {
            this.computerId = computerId;
            this.name = name;
            this.tailnet = tailnet;
            this.lan = lan;
            this.paired = paired;
            this.joinable = joinable;
        }

        boolean hasTailnet() { return tailnet != null; }
        boolean hasLan() { return lan != null; }
    }

    static List<Row> merge(List<TailnetDiscovery.Candidate> tailnet, List<LanDiscovery.Service> lan,
                           Set<String> pairedIds) {
        Map<String, TailnetDiscovery.Candidate> candidates = new LinkedHashMap<>();
        if (tailnet != null) {
            for (TailnetDiscovery.Candidate candidate : tailnet) {
                if (candidate != null && candidate.computerId != null && !candidate.computerId.isEmpty()) {
                    candidates.putIfAbsent(candidate.computerId, candidate);
                }
            }
        }
        Map<String, LanDiscovery.Service> services = new LinkedHashMap<>();
        if (lan != null) {
            for (LanDiscovery.Service service : lan) {
                if (service != null && service.computerId != null && !service.computerId.isEmpty()) {
                    services.putIfAbsent(service.computerId, service);
                }
            }
        }
        Set<String> ids = new LinkedHashSet<>(candidates.keySet());
        ids.addAll(services.keySet());
        Set<String> paired = pairedIds == null ? new LinkedHashSet<>() : pairedIds;

        List<Row> rows = new ArrayList<>();
        for (String id : ids) {
            TailnetDiscovery.Candidate candidate = candidates.get(id);
            LanDiscovery.Service service = services.get(id);
            String name = candidate != null && candidate.name != null && !candidate.name.trim().isEmpty()
                ? candidate.name
                : service != null && service.name != null && !service.name.trim().isEmpty()
                    ? service.name : id;
            boolean joinable = candidate != null || (service != null && service.joinable);
            rows.add(new Row(id, name, candidate, service, paired.contains(id), joinable));
        }
        rows.sort((left, right) -> left.name.compareToIgnoreCase(right.name));
        return rows;
    }

    private PairingDiscovery() {}
}
