const serverGrid = document.querySelector("#server-grid");
const staleSummary = document.querySelector("#stale-summary");
const statusMessage = document.querySelector("#status-message");
const serverCards = new Map();
const MAX_SNAPSHOT_POLL_MS = 3000;
const WARN_ICON_SVG =
    '<svg class="warn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
let serverNames = [];
let loadingSnapshots = false;

function escapeHtml(text) {
    return String(text)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/\"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

function formatLastSeen(timestamp) {
    if (!timestamp) {
        return "No data";
    }
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) {
        return "No data";
    }
    return date.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
    });
}

function percent(part, total) {
    if (!total || Number.isNaN(total)) {
        return 0;
    }
    return clampPercent(Math.round((part / total) * 100));
}

function clampPercent(value) {
    if (!Number.isFinite(value)) {
        return 0;
    }
    return Math.max(0, Math.min(100, Math.round(value)));
}

function formatMemoryGb(memoryMb) {
    const value = Number(memoryMb);
    if (!Number.isFinite(value)) {
        return 0;
    }
    return Math.max(0, Math.round(value / 1024));
}

function renderProcessFooter(device) {
    const processes = device.processes || [];
    if (!processes.length) {
        return "";
    }
    const primary = [...processes].sort(
        (a, b) => Number(b.memory_mb || 0) - Number(a.memory_mb || 0),
    )[0];
    const procGb = formatMemoryGb(primary.memory_mb);
    return `<span class="proc-primary"><span class="proc-user" data-overflow-title="${escapeHtml(primary.user)}">${escapeHtml(primary.user)}</span><span class="proc-sep">·</span><span class="proc-mem">${procGb}G</span></span>`;
}

function syncOverflowTooltips(root) {
    if (!root || typeof root.querySelectorAll !== "function") {
        return;
    }
    root.querySelectorAll("[data-overflow-title]").forEach((element) => {
        const isClipped =
            element.scrollWidth > element.clientWidth + 1 ||
            element.scrollHeight > element.clientHeight + 1;
        if (isClipped) {
            element.title = element.dataset.overflowTitle;
        } else {
            element.removeAttribute("title");
        }
    });
}

function renderStaleSummary(snapshots) {
    if (!staleSummary) {
        return;
    }
    if (!snapshots || !snapshots.length) {
        staleSummary.textContent = "";
        return;
    }
    const staleCount = snapshots.filter((server) => server.is_stale).length;
    staleSummary.textContent = staleCount > 0 ? `${staleCount} stale` : "";
}

async function loadSnapshots() {
    if (loadingSnapshots) {
        return;
    }
    if (!serverNames.length) {
        renderEmpty();
        return;
    }
    loadingSnapshots = true;
    try {
        const response = await fetch("/api/snapshots");
        if (!response.ok) {
            throw new Error(`/api/snapshots responded with ${response.status}`);
        }
        const snapshots = await response.json();
        renderStatusMessage("");
        if (!snapshots.length) {
            renderEmpty();
            return;
        }
        snapshots.forEach((snapshot) => renderSingleServer(snapshot));
        renderStaleSummary(snapshots);
    } catch (error) {
        renderStatusMessage(`Error: ${error.message}`, "error");
    } finally {
        loadingSnapshots = false;
    }
}

async function loadConfig() {
    const response = await fetch("/api/config");
    if (!response.ok) {
        throw new Error(`/api/config responded with ${response.status}`);
    }
    const config = await response.json();
    serverNames = config.servers.map((serverName) => String(serverName));
    return Number(config.poll_interval_seconds) * 1000;
}

function renderEmpty() {
    serverCards.clear();
    if (staleSummary) {
        staleSummary.textContent = "";
    }
    serverGrid.innerHTML = '<p class="empty">No servers configured yet.</p>';
}

function ensureServerCard(serverName) {
    let card = serverCards.get(serverName);
    if (!card) {
        card = document.createElement("div");
        serverCards.set(serverName, card);
        serverGrid.appendChild(card);
    }
    return card;
}

function renderSingleServer(server) {
    const card = ensureServerCard(server.name);
    renderServerCard(card, server);
}

function renderServerCard(card, server) {
    const hasWarning = Boolean(server.warnings && server.warnings.length);
    const devices = server.devices || [];
    const hasNoDeviceData = !devices.length;
    const isCompact = hasWarning && hasNoDeviceData;
    const lastSeen = formatLastSeen(server.last_seen);
    const isWaiting = !server.last_seen && hasNoDeviceData;
    const statusDotClass = isWaiting ? "waiting" : server.is_stale ? "stale" : "ok";
    const snapshotAge =
        server.is_stale && server.last_seen ? `Stale · ${lastSeen}` : lastSeen;

    card.className = `server-card${server.is_stale ? " stale" : ""}${isCompact ? " compact" : ""}`;
    card.innerHTML = "";

    const rail = document.createElement("div");
    rail.className = "server-rail";

    const railWarningHtml =
        hasWarning && !isCompact
            ? `<div class="rail-warning">${WARN_ICON_SVG}<span class="rail-warning-text" data-overflow-title="${escapeHtml(server.warnings[0])}">${escapeHtml(server.warnings[0])}</span></div>`
            : "";

    rail.innerHTML = `
        <div class="server-title-row">
            <span class="status-dot ${statusDotClass}"></span>
            <h3 class="server-name" data-overflow-title="${escapeHtml(server.name)}">${escapeHtml(server.name)}</h3>
        </div>
        <span class="header-meta">${snapshotAge}</span>
        ${railWarningHtml}
    `;

    card.appendChild(rail);

    if (isCompact) {
        const compactPane = document.createElement("div");
        compactPane.className = "compact-pane";
        compactPane.innerHTML = `<div class="warning-inline">${WARN_ICON_SVG}<span class="warning-inline-text" data-overflow-title="${escapeHtml(server.warnings[0])}">${escapeHtml(server.warnings[0])}</span></div>`;
        card.appendChild(compactPane);
        syncOverflowTooltips(card);
        return;
    }

    const deviceGrid = document.createElement("div");
    deviceGrid.className = "device-grid";

    if (!hasNoDeviceData) {
        devices.forEach((device) => {
            const memPercent = percent(device.memory_used_mb, device.memory_total_mb);
            const utilPercent = clampPercent(device.utilization_percent ?? 0);
            const usedGb = formatMemoryGb(device.memory_used_mb);
            const totalGb = formatMemoryGb(device.memory_total_mb);
            const memoryLabel = `${usedGb}/${totalGb}G`;

            const deviceDiv = document.createElement("div");
            deviceDiv.className = "device-item";

            const deviceHeader = document.createElement("div");
            deviceHeader.className = "device-header";
            const deviceName = String(device.display_name || device.name || "");
            deviceHeader.innerHTML = `
                <span class="device-name" data-overflow-title="#${device.index} ${escapeHtml(deviceName)}">#${device.index} ${escapeHtml(deviceName)}</span>
            `;
            deviceDiv.appendChild(deviceHeader);

            const bars = document.createElement("div");
            bars.className = "device-bars";
            bars.innerHTML = `
                <div class="metric-row">
                    <div class="bar memory"><span style="width: ${memPercent}%"></span></div>
                    <span class="metric-value">${memoryLabel}</span>
                </div>
                <div class="metric-row">
                    <div class="bar utilization"><span style="width: ${utilPercent}%"></span></div>
                    <span class="metric-value">${utilPercent}%</span>
                </div>
            `;
            deviceDiv.appendChild(bars);

            const footer = document.createElement("div");
            footer.className = "device-footer";
            footer.innerHTML = renderProcessFooter(device);
            deviceDiv.appendChild(footer);

            deviceGrid.appendChild(deviceDiv);
        });
    } else if (!hasWarning) {
        const empty = document.createElement("div");
        empty.className = "device-empty";
        empty.textContent = "No device data";
        deviceGrid.appendChild(empty);
    }

    card.appendChild(deviceGrid);
    syncOverflowTooltips(card);
}

function renderStatusMessage(message, variant = "") {
    if (!statusMessage) {
        return;
    }
    statusMessage.textContent = message;
    statusMessage.className = `status-message${variant ? ` ${variant}` : ""}`;
}

async function start() {
    try {
        const pollInterval = await loadConfig();
        document.addEventListener?.("visibilitychange", () => {
            if (!document.hidden) {
                loadSnapshots();
            }
        });
        globalThis.addEventListener?.("resize", () => syncOverflowTooltips(serverGrid));
        await loadSnapshots();
        const snapshotInterval = Math.max(1000, Math.min(MAX_SNAPSHOT_POLL_MS, pollInterval));
        setInterval(() => {
            if (!document.hidden) {
                loadSnapshots();
            }
        }, snapshotInterval);
    } catch (error) {
        renderStatusMessage(`Error: ${error.message}`, "error");
    }
}

start();

// Keep Node imports treating this browser script as an ES module.
export {};
