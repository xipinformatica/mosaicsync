# 1.33.0.103 startup review

P6 is implemented. New Tab postpones 70 listener registrations in the instrumented page until visible idle time or first use. A named device skips the platform request. The setup path introduces no new module download, timer or wait for the user. Busy and hidden pages can use the same synchronous binding path when a panel opens.

In a two-CPU Node simulation of cold local reads and warm session-cache reads, both paths reached interaction with 58 registered element listeners instead of 128. All 128 were active after both panels opened. These counts apply to the test page. Timing differences were small. Real-browser input delay and memory on older hardware remain to be measured with the [release checklist](docs/QA-1.33.0.103.md).
