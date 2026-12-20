# Follow-up after 1.33.0.105

The P6 investigation compared simultaneous New Tab starts in isolated Node processes and measured the shared background startup check separately. The existing background coalescing remains enabled. A shared cross-tab profile cache is deferred pending evidence that a safe implementation improves real browser performance.

On a low-end PC, repeat cold and warm opens with 1, 3 and 10 tabs, hidden and visible, with uploaded artwork. Measure paint and keyboard or mouse response alongside retained browser memory. Verify local changes, permission changes, Space switches, cancelled tabs, restarted workers and failed reads before considering any sharing.

Keep the seven-, eight-, nine- and 28-step recordings in the regression set, including real worker suspension during repair and mixed versions. A worker restart within one browser session and a full browser exit have different storage lifetimes.
