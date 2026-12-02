function createUpdaterController({ appUpdater }) {
  return {
    getStatus(req, res) {
      const cfg = appUpdater.getConfig();
      res.json({
        success: true,
        status: {
          ...appUpdater.status,
          currentVersion: appUpdater.getCurrentVersion(),
        },
        config: {
          repo: cfg.repo,
          branch: cfg.branch,
          customManifestUrl: cfg.customManifestUrl,
          hasToken: Boolean(cfg.githubToken),
        },
      });
    },

    async check(req, res) {
      try {
        const status = await appUpdater.checkForUpdates();
        res.json({ success: true, status });
      } catch (err) {
        res.status(500).json({ success: false, error: err?.message || String(err) });
      }
    },

    async apply(req, res) {
      try {
        appUpdater.downloadAndApplyUpdate().catch((err) => {
          console.error('[AppUpdater] Apply failed:', err);
        });
        res.json({ success: true, status: appUpdater.status });
      } catch (err) {
        res.status(500).json({ success: false, error: err?.message || String(err) });
      }
    },

    saveConfig(req, res) {
      try {
        const saved = appUpdater.saveConfig(req.body || {});
        res.json({
          success: true,
          config: {
            repo: saved.repo,
            branch: saved.branch,
            customManifestUrl: saved.customManifestUrl,
            hasToken: Boolean(saved.githubToken),
          },
        });
      } catch (err) {
        res.status(500).json({ success: false, error: err?.message || String(err) });
      }
    },
  };
}

module.exports = { createUpdaterController };
