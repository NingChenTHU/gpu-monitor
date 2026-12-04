import assert from "node:assert/strict";
import test from "node:test";
import { clearInterval as realClearInterval, setInterval as realSetInterval } from "node:timers";
import { pathToFileURL } from "node:url";

class FakeElement {
    constructor() {
        this.children = [];
        this.className = "";
        this.textContent = "";
        this.clearWrites = 0;
        this._innerHTML = "";
    }

    get innerHTML() {
        return this._innerHTML;
    }

    set innerHTML(value) {
        this._innerHTML = value;
        this.children = [];
        if (value === "") {
            this.clearWrites += 1;
        }
    }

    appendChild(child) {
        this.children.push(child);
        return child;
    }

    querySelectorAll() {
        return [];
    }
}

function waitFor(condition) {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        const timer = realSetInterval(() => {
            if (condition()) {
                realClearInterval(timer);
                resolve();
            } else if (Date.now() - started > 1000) {
                realClearInterval(timer);
                reject(new Error("Timed out waiting for condition"));
            }
        }, 0);
    });
}

function setupDom(serverGrid, statusMessage, staleSummary = new FakeElement()) {
    globalThis.document = {
        hidden: false,
        querySelector(selector) {
            if (selector === "#server-grid") {
                return serverGrid;
            }
            if (selector === "#status-message") {
                return statusMessage;
            }
            if (selector === "#stale-summary") {
                return staleSummary;
            }
            return null;
        },
        createElement() {
            return new FakeElement();
        },
    };
}

test("initial load does not render a loading row", async () => {
    const serverGrid = new FakeElement();
    const statusMessage = new FakeElement();

    setupDom(serverGrid, statusMessage);
    globalThis.fetch = async () => new Promise(() => {});

    const appUrl = pathToFileURL("gpu_monitor/static/app.js");
    appUrl.search = `?t=${Date.now()}-no-loading`;
    await import(appUrl.href);

    assert.equal(serverGrid.innerHTML, "");
});

test("config load errors render in status message", async () => {
    const serverGrid = new FakeElement();
    const statusMessage = new FakeElement();

    setupDom(serverGrid, statusMessage);
    globalThis.fetch = async () => ({ ok: false, status: 500 });

    const appUrl = pathToFileURL("gpu_monitor/static/app.js");
    appUrl.search = `?t=${Date.now()}-config-error`;
    await import(appUrl.href);
    await waitFor(() => statusMessage.textContent.includes("/api/config"));

    assert.equal(serverGrid.innerHTML, "");
    assert.equal(statusMessage.className, "status-message error");
});

test("scheduled polling keeps existing content while fetching new data", async () => {
    const serverGrid = { innerHTML: "" };
    const statusMessage = new FakeElement();
    let scheduledPoll;

    setupDom(serverGrid, statusMessage);
    globalThis.setInterval = (callback) => {
        scheduledPoll = callback;
        return 1;
    };
    globalThis.fetch = async (url) => {
        if (url === "/api/config") {
            return {
                ok: true,
                async json() {
                    return { poll_interval_seconds: 20, servers: [] };
                },
            };
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const appUrl = pathToFileURL("gpu_monitor/static/app.js");
    appUrl.search = `?t=${Date.now()}`;
    await import(appUrl.href);
    await waitFor(() => typeof scheduledPoll === "function");

    assert.equal(serverGrid.innerHTML, '<p class="empty">No servers configured yet.</p>');

    scheduledPoll();

    assert.equal(serverGrid.innerHTML, '<p class="empty">No servers configured yet.</p>');
});

test("snapshot polling reuses existing server cards and updates stale summary", async () => {
    const serverGrid = new FakeElement();
    const statusMessage = new FakeElement();
    const staleSummary = new FakeElement();
    let scheduledPoll;
    let snapshotRequests = 0;

    const makeServer = (name, memoryUsedMb, isStale = false) => ({
        name,
        last_seen: "2026-01-01T12:00:00Z",
        is_stale: isStale,
        warnings: [],
        devices: [
            {
                index: 0,
                name: "NVIDIA RTX A6000",
                memory_used_mb: memoryUsedMb,
                memory_total_mb: 49152,
                utilization_percent: 82,
                processes: [],
            },
        ],
    });

    setupDom(serverGrid, statusMessage, staleSummary);
    globalThis.setInterval = (callback) => {
        scheduledPoll = callback;
        return 1;
    };
    globalThis.fetch = async (url) => {
        if (url === "/api/config") {
            return {
                ok: true,
                async json() {
                    return { poll_interval_seconds: 20, servers: ["gpu-a", "gpu-b"] };
                },
            };
        }
        if (url === "/api/snapshots") {
            snapshotRequests += 1;
            return {
                ok: true,
                async json() {
                    return [
                        makeServer("gpu-a", snapshotRequests === 1 ? 1000 : 2000, false),
                        makeServer("gpu-b", 3000, snapshotRequests === 1),
                    ];
                },
            };
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const appUrl = pathToFileURL("gpu_monitor/static/app.js");
    appUrl.search = `?t=${Date.now()}-reuse`;
    await import(appUrl.href);
    await waitFor(() => typeof scheduledPoll === "function");

    assert.equal(serverGrid.innerHTML, "");
    assert.equal(staleSummary.textContent, "1 stale");
    const firstCards = [...serverGrid.children];
    serverGrid.clearWrites = 0;

    scheduledPoll();
    await waitFor(() => snapshotRequests === 2);

    assert.equal(staleSummary.textContent, "");
    assert.equal(serverGrid.clearWrites, 0);
    assert.equal(serverGrid.children[0], firstCards[0]);
    assert.equal(serverGrid.children[1], firstCards[1]);
});

test("device names prefer backend display names and attach overflow tooltip source", async () => {
    const serverGrid = new FakeElement();
    const statusMessage = new FakeElement();

    setupDom(serverGrid, statusMessage);
    globalThis.setInterval = () => 1;
    globalThis.fetch = async (url) => {
        if (url === "/api/config") {
            return {
                ok: true,
                async json() {
                    return { poll_interval_seconds: 20, servers: ["gpu-a"] };
                },
            };
        }
        if (url === "/api/snapshots") {
            return {
                ok: true,
                async json() {
                    return [
                        {
                            name: "gpu-a",
                            last_seen: "2026-01-01T12:00:00Z",
                            is_stale: false,
                            warnings: [],
                            devices: [
                                {
                                    index: 0,
                                    name: "NVIDIA H100 PCIe",
                                    display_name: "H100 PCIe",
                                    memory_used_mb: 1000,
                                    memory_total_mb: 81559,
                                    utilization_percent: 20,
                                    processes: [],
                                },
                                {
                                    index: 1,
                                    name: "NVIDIA RTX PRO 6000 Blackwell Workstation Edition",
                                    display_name: "RTX PRO 6000 Blackwell Workstation Edition",
                                    memory_used_mb: 2000,
                                    memory_total_mb: 98304,
                                    utilization_percent: 40,
                                    processes: [],
                                },
                            ],
                        },
                    ];
                },
            };
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const appUrl = pathToFileURL("gpu_monitor/static/app.js");
    appUrl.search = `?t=${Date.now()}-device-name`;
    await import(appUrl.href);
    await waitFor(() => serverGrid.children.length === 1);

    const deviceGrid = serverGrid.children[0].children[1];
    const firstDeviceHeader = deviceGrid.children[0].children[0].innerHTML;
    const secondDeviceHeader = deviceGrid.children[1].children[0].innerHTML;

    assert.match(firstDeviceHeader, /#0 H100 PCIe/);
    assert.doesNotMatch(firstDeviceHeader, /NVIDIA H100 PCIe/);
    assert.doesNotMatch(firstDeviceHeader, /\stitle=/);
    assert.match(secondDeviceHeader, /#1 RTX PRO 6000 Blackwell Workstation Edition/);
    assert.match(
        secondDeviceHeader,
        /data-overflow-title="#1 RTX PRO 6000 Blackwell Workstation Edition"/,
    );
});

test("device names fall back to names without device type labels", async () => {
    const serverGrid = new FakeElement();
    const statusMessage = new FakeElement();

    setupDom(serverGrid, statusMessage);
    globalThis.setInterval = () => 1;
    globalThis.fetch = async (url) => {
        if (url === "/api/config") {
            return {
                ok: true,
                async json() {
                    return { poll_interval_seconds: 20, servers: ["npu-a"] };
                },
            };
        }
        if (url === "/api/snapshots") {
            return {
                ok: true,
                async json() {
                    return [
                        {
                            name: "npu-a",
                            device_type: "npu",
                            last_seen: "2026-01-01T12:00:00Z",
                            is_stale: false,
                            warnings: [],
                            devices: [
                                {
                                    index: 0,
                                    device_type: "npu",
                                    name: "Ascend 910B",
                                    memory_used_mb: 2048,
                                    memory_total_mb: 65536,
                                    utilization_percent: 45,
                                    processes: [],
                                },
                            ],
                        },
                    ];
                },
            };
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const appUrl = pathToFileURL("gpu_monitor/static/app.js");
    appUrl.search = `?t=${Date.now()}-npu-labels`;
    await import(appUrl.href);
    await waitFor(() => serverGrid.children.length === 1);

    const rail = serverGrid.children[0].children[0].innerHTML;
    const deviceGrid = serverGrid.children[0].children[1];
    const deviceHeader = deviceGrid.children[0].children[0].innerHTML;

    assert.doesNotMatch(rail, /device-pill/);
    assert.match(deviceHeader, /#0 Ascend 910B/);
    assert.doesNotMatch(deviceHeader, /NPU #0/);
});

test("compact warning servers keep rail plus compact warning pane", async () => {
    const serverGrid = new FakeElement();
    const statusMessage = new FakeElement();

    setupDom(serverGrid, statusMessage);
    globalThis.setInterval = () => 1;
    globalThis.fetch = async (url) => {
        if (url === "/api/config") {
            return {
                ok: true,
                async json() {
                    return { poll_interval_seconds: 20, servers: ["edge-a"] };
                },
            };
        }
        if (url === "/api/snapshots") {
            return {
                ok: true,
                async json() {
                    return [
                        {
                            name: "edge-a",
                            last_seen: null,
                            is_stale: true,
                            warnings: ["Waiting for first data"],
                            devices: [],
                        },
                    ];
                },
            };
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const appUrl = pathToFileURL("gpu_monitor/static/app.js");
    appUrl.search = `?t=${Date.now()}-compact`;
    await import(appUrl.href);
    await waitFor(() => serverGrid.children.length === 1);

    const card = serverGrid.children[0];
    assert.match(card.className, /\bcompact\b/);
    assert.equal(card.children.length, 2);
    assert.equal(card.children[0].className, "server-rail");
    assert.equal(card.children[1].className, "compact-pane");
    assert.match(card.children[1].innerHTML, /Waiting for first data/);
});

test("process footer displays only the highest-memory process without overflow badge", async () => {
    const serverGrid = new FakeElement();
    const statusMessage = new FakeElement();

    setupDom(serverGrid, statusMessage);
    globalThis.setInterval = () => 1;
    globalThis.fetch = async (url) => {
        if (url === "/api/config") {
            return {
                ok: true,
                async json() {
                    return { poll_interval_seconds: 20, servers: ["gpu-a"] };
                },
            };
        }
        if (url === "/api/snapshots") {
            return {
                ok: true,
                async json() {
                    return [
                        {
                            name: "gpu-a",
                            last_seen: "2026-01-01T12:00:00Z",
                            is_stale: false,
                            warnings: [],
                            devices: [
                                {
                                    index: 0,
                                    name: "NVIDIA H100 PCIe",
                                    display_name: "H100 PCIe",
                                    memory_used_mb: 70000,
                                    memory_total_mb: 81559,
                                    utilization_percent: 90,
                                    processes: [
                                        { user: "bob", memory_mb: 20480 },
                                        { user: "alice", memory_mb: 40960 },
                                        { user: "carol", memory_mb: 10240 },
                                    ],
                                },
                            ],
                        },
                    ];
                },
            };
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const appUrl = pathToFileURL("gpu_monitor/static/app.js");
    appUrl.search = `?t=${Date.now()}-proc-primary`;
    await import(appUrl.href);
    await waitFor(() => serverGrid.children.length === 1);

    const deviceGrid = serverGrid.children[0].children[1];
    const footerHtml = deviceGrid.children[0].children[2].innerHTML;

    assert.match(footerHtml, />alice</);
    assert.match(footerHtml, />·</);
    assert.match(footerHtml, />40G</);
    assert.doesNotMatch(footerHtml, /proc-more/);
    assert.doesNotMatch(footerHtml, /\+2/);
});
