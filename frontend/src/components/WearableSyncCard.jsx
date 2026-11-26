import { useState, useEffect } from "react";
import api from "../services/api";

function WearableSyncCard({ onSyncSuccess }) {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState(null);
  const [error, setError] = useState("");
  
  // Modals
  const [showConfigModal, setShowConfigModal] = useState(false);
  const [showGuideModal, setShowGuideModal] = useState(false);
  const [showManualModal, setShowManualModal] = useState(false);

  // Manual Quick Log Form
  const [manualSteps, setManualSteps] = useState("");
  const [manualHr, setManualHr] = useState("");
  const [manualSleep, setManualSleep] = useState("");
  const [manualSys, setManualSys] = useState("");
  const [manualDia, setManualDia] = useState("");
  const [manualSpo2, setManualSpo2] = useState("");
  const [savingManual, setSavingManual] = useState(false);

  // Form states for API config modal
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [savingCreds, setSavingCreds] = useState(false);
  const [configSuccess, setConfigSuccess] = useState("");

  const loadStatus = async () => {
    try {
      setLoading(true);
      setError("");
      const res = await api.get(`/google-fit/status?_t=${Date.now()}`);
      setStatus(res.data);
      if (res.data?.lastSyncedData) {
        setSyncResult(res.data.lastSyncedData);
        if (res.data.lastSyncedData.steps) {
          setManualSteps(String(res.data.lastSyncedData.steps));
        }
      }
    } catch (err) {
      console.warn("Could not fetch Google Fit status:", err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadStatus();
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get("fit_connected")) {
      setTimeout(loadStatus, 500);
    }
  }, []);

  const handleConnect = async () => {
    try {
      setError("");
      const res = await api.get("/google-fit/auth-url?email=amrutha050605@gmail.com");
      if (res.data?.authUrl) {
        window.location.href = res.data.authUrl;
      }
    } catch (err) {
      const msg =
        err.response?.data?.message ||
        err.response?.data?.error ||
        "Could not generate Google authorization link.";
      setError(msg);
      if (err.response?.data?.configured === false) {
        setShowConfigModal(true);
      }
    }
  };

  const handleSync = async () => {
    if (!status?.connected) {
      handleConnect();
      return;
    }
    try {
      setSyncing(true);
      setError("");
      setSyncResult(null);

      const timezoneOffset = new Date().getTimezoneOffset();
      const res = await api.post("/google-fit/sync", { timezoneOffset });

      if (res.data?.success) {
        setSyncResult(res.data.syncedData);
        await loadStatus();
        if (onSyncSuccess) {
          onSyncSuccess(res.data.syncedData);
        }
      }
    } catch (err) {
      console.error("Sync error:", err);
      const msg =
        err.response?.data?.error ||
        err.response?.data?.message ||
        "Failed to sync vitals from Google Fit.";
      setError(msg);
    } finally {
      setSyncing(false);
    }
  };

  const handleManualWatchSubmit = async (e) => {
    e.preventDefault();
    try {
      setSavingManual(true);
      setError("");

      const payload = {};
      if (manualSteps.trim()) payload.steps = parseInt(manualSteps.trim(), 10);
      if (manualHr.trim()) payload.heartRate = parseInt(manualHr.trim(), 10);
      if (manualSleep.trim()) payload.sleepHours = parseFloat(manualSleep.trim());
      if (manualSys.trim()) payload.bpSystolic = parseInt(manualSys.trim(), 10);
      if (manualDia.trim()) payload.bpDiastolic = parseInt(manualDia.trim(), 10);
      if (manualSpo2.trim()) payload.bloodOxygen = parseInt(manualSpo2.trim(), 10);

      const res = await api.post("/google-fit/sync-watch", payload);

      if (res.data?.success) {
        setSyncResult(res.data.syncedData);
        setShowManualModal(false);
        await loadStatus();
        if (onSyncSuccess) {
          onSyncSuccess(res.data.syncedData);
        }
      }
    } catch (err) {
      setError(err.response?.data?.error || "Failed to save watch vitals.");
    } finally {
      setSavingManual(false);
    }
  };

  const handleDisconnect = async () => {
    if (!window.confirm("Are you sure you want to disconnect Google Fit?")) return;
    try {
      await api.post("/google-fit/disconnect");
      setStatus((prev) => ({ ...prev, connected: false }));
      setSyncResult(null);
    } catch (err) {
      console.error("Disconnect error:", err);
    }
  };

  const handleSaveCredentials = async (e) => {
    e.preventDefault();
    try {
      setSavingCreds(true);
      setError("");
      setConfigSuccess("");

      const res = await api.post("/google-fit/save-credentials", {
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim(),
      });

      if (res.data?.success) {
        setConfigSuccess("Credentials saved successfully! You can now connect.");
        await loadStatus();
        setTimeout(() => {
          setShowConfigModal(false);
          setConfigSuccess("");
        }, 1500);
      }
    } catch (err) {
      setError(err.response?.data?.error || "Failed to save credentials.");
    } finally {
      setSavingCreds(false);
    }
  };

  return (
    <div className="bg-[#0d1322] border border-slate-800 hover:border-slate-700/80 rounded-2xl shadow-xl p-5 mb-6 transition">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        {/* Left: Device & App identity */}
        <div className="flex items-start sm:items-center gap-3.5">
          <div className="w-12 h-12 rounded-2xl bg-gradient-to-tr from-blue-600 via-indigo-600 to-emerald-500 flex items-center justify-center text-2xl shadow-lg shadow-indigo-900/30 shrink-0">
            ⌚
          </div>
          <div>
            <div className="flex items-center gap-2.5 flex-wrap">
              <h3 className="text-base font-bold text-white">
                Da Fit & Google Fit Smartwatch Bridge
              </h3>
              {status?.connected ? (
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-950/60 text-emerald-400 border border-emerald-500/30">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                    Google Fit Connected
                  </span>
                  {status?.daFitDetected ? (
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-blue-950/60 text-blue-400 border border-blue-500/30" title="Da Fit stream active in Google Fit">
                      <span>✓</span> Da Fit Stream Active
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-800/80 text-slate-300 border border-slate-700">
                      Da Fit Ready
                    </span>
                  )}
                </div>
              ) : (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-950/60 text-amber-400 border border-amber-500/30">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
                  Ready to Link
                </span>
              )}
            </div>

            <p className="text-xs text-slate-400 mt-1">
              Account: <span className="text-slate-300 font-medium">{status?.googleEmail || "amrutha050605@gmail.com"}</span>
              {status?.connected ? (
                status?.lastSyncedAt ? (
                  <span className="ml-2 text-slate-400">
                    • Last synced: {new Date(status.lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                ) : (
                  <span className="ml-2 text-emerald-400 font-medium">
                    • Connected! Ready to sync vitals
                  </span>
                )
              ) : (
                <span className="ml-2 text-amber-400/90">
                  • Click &quot;Connect Google Fit&quot; below to link your watch
                </span>
              )}
            </p>
          </div>
        </div>

        {/* Right: Actions */}
        <div className="flex items-center gap-2 flex-wrap">
          {status?.connected ? (
            <button
              onClick={handleSync}
              disabled={syncing}
              className="px-4 py-2 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white text-xs sm:text-sm font-semibold rounded-xl shadow-lg shadow-emerald-900/30 transition flex items-center gap-2 cursor-pointer active:scale-[0.98] disabled:opacity-50"
            >
              {syncing ? (
                <>
                  <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  <span>Syncing Vitals...</span>
                </>
              ) : (
                <>
                  <span>⚡ Sync Wearable</span>
                </>
              )}
            </button>
          ) : (
            <>
              <button
                onClick={handleConnect}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-xs sm:text-sm font-semibold rounded-xl shadow-lg shadow-blue-600/30 transition flex items-center gap-2 cursor-pointer active:scale-[0.98]"
              >
                <span>🔗 Connect Google Fit</span>
              </button>

              <button
                onClick={() => setShowConfigModal(true)}
                className="px-3 py-2 bg-slate-800/80 hover:bg-slate-700 border border-slate-700 text-slate-300 text-xs font-medium rounded-xl transition cursor-pointer"
                title="Configure Google Cloud OAuth Client ID"
              >
                ⚙️ Setup API
              </button>
            </>
          )}

          {/* Quick Manual Entry from Watch Screen */}
          <button
            onClick={() => setShowManualModal(true)}
            className="px-3.5 py-2 bg-indigo-950/60 hover:bg-indigo-900/70 border border-indigo-500/40 text-indigo-300 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer flex items-center gap-1.5 shadow-md shadow-indigo-950/50"
            title="Log readings directly from your Da Fit watch screen or mobile app"
          >
            <span>✍️</span>
            <span>Da Fit Quick Log</span>
          </button>

          {/* Setup Guide Button */}
          <button
            onClick={() => setShowGuideModal(true)}
            className="px-2.5 py-2 bg-slate-800/60 hover:bg-slate-700/80 border border-slate-700/60 text-slate-300 text-xs font-medium rounded-xl transition cursor-pointer"
            title="Da Fit to Google Fit linking instructions"
          >
            ❓ Guide
          </button>

          {status?.connected && (
            <button
              onClick={handleDisconnect}
              className="px-2.5 py-2 bg-slate-800/40 hover:bg-red-950/40 border border-slate-800 hover:border-red-500/40 text-slate-400 hover:text-red-300 text-xs font-medium rounded-xl transition cursor-pointer"
              title="Disconnect Google Fit"
            >
              Disconnect
            </button>
          )}
        </div>
      </div>

      {/* Sync Success Results Banner */}
      {syncResult && (
        <div className="mt-4 p-3.5 bg-emerald-950/40 border border-emerald-500/40 rounded-xl text-xs sm:text-sm text-emerald-300">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2.5 flex-wrap">
              <span className="font-semibold text-emerald-400">✓ Vitals Synchronized:</span>
              {syncResult.steps != null && (
                <span className="bg-emerald-900/60 px-2.5 py-1 rounded-lg border border-emerald-500/40 font-medium">
                  👣 {syncResult.steps.toLocaleString()} steps
                </span>
              )}
              {syncResult.heartRate != null && syncResult.heartRate > 0 && (
                <span className="bg-emerald-900/60 px-2.5 py-1 rounded-lg border border-emerald-500/40 font-medium">
                  ❤️ {syncResult.heartRate} bpm pulse
                </span>
              )}
              {syncResult.bpSystolic != null && syncResult.bpDiastolic != null && (
                <span className="bg-emerald-900/60 px-2.5 py-1 rounded-lg border border-emerald-500/40 font-medium">
                  🫀 {syncResult.bpSystolic}/{syncResult.bpDiastolic} mmHg BP
                </span>
              )}
              {syncResult.sleepHours != null && syncResult.sleepHours > 0 && (
                <span className="bg-emerald-900/60 px-2.5 py-1 rounded-lg border border-emerald-500/40 font-medium">
                  💤 {syncResult.sleepHours} hrs sleep
                </span>
              )}
              {syncResult.bloodOxygen != null && syncResult.bloodOxygen > 0 && (
                <span className="bg-emerald-900/60 px-2.5 py-1 rounded-lg border border-emerald-500/40 font-medium text-sky-300">
                  🫁 {syncResult.bloodOxygen}% SpO2
                </span>
              )}
              {syncResult.exerciseMinutes != null && syncResult.exerciseMinutes > 0 && (
                <span className="bg-emerald-900/60 px-2.5 py-1 rounded-lg border border-emerald-500/40 font-medium text-slate-300">
                  ⏱️ {syncResult.exerciseMinutes} active mins
                </span>
              )}
            </div>
            <button
              onClick={() => setSyncResult(null)}
              className="text-slate-400 hover:text-white text-xs ml-auto cursor-pointer"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {/* Error Message */}
      {error && (
        <div className="mt-3 p-3 bg-red-950/40 border border-red-500/40 rounded-xl text-red-300 text-xs flex items-center justify-between">
          <span className="flex items-center gap-2">
            <span>⚠️</span>
            <span>{error}</span>
          </span>
          <button
            onClick={() => setError("")}
            className="text-slate-400 hover:text-white ml-2 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* ==========================================================
          MODAL 1: Da Fit Fast Entry (Read directly from watch screen)
      ========================================================== */}
      {showManualModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4">
          <div className="bg-[#0d1322] border border-slate-700 rounded-3xl p-6 max-w-md w-full shadow-2xl relative">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <span className="text-xl">⌚</span>
                <h3 className="text-lg font-bold text-white">
                  Da Fit / Watch Screen Fast Log
                </h3>
              </div>
              <button
                onClick={() => setShowManualModal(false)}
                className="text-slate-400 hover:text-white p-1 rounded-lg text-lg cursor-pointer"
              >
                ✕
              </button>
            </div>

            <p className="text-xs text-slate-400 mt-3 mb-4 leading-relaxed">
              Quickly sync all physiological vitals from your watch screen or Da Fit app to your Digital Twin:
            </p>

            <form onSubmit={handleManualWatchSubmit} className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    👣 Steps Today
                  </label>
                  <input
                    type="number"
                    placeholder="e.g. 2500"
                    value={manualSteps}
                    onChange={(e) => setManualSteps(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-hidden focus:border-emerald-500 font-medium"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    ❤️ Heart Rate (BPM)
                  </label>
                  <input
                    type="number"
                    placeholder="e.g. 74"
                    value={manualHr}
                    onChange={(e) => setManualHr(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-hidden focus:border-rose-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    💤 Sleep Duration (Hours)
                  </label>
                  <input
                    type="number"
                    step="0.1"
                    placeholder="e.g. 7.5"
                    value={manualSleep}
                    onChange={(e) => setManualSleep(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-hidden focus:border-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    🫁 Blood Oxygen - SpO2 (%)
                  </label>
                  <input
                    type="number"
                    placeholder="e.g. 98"
                    value={manualSpo2}
                    onChange={(e) => setManualSpo2(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-hidden focus:border-sky-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    Systolic BP (optional)
                  </label>
                  <input
                    type="number"
                    placeholder="e.g. 120"
                    value={manualSys}
                    onChange={(e) => setManualSys(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-hidden focus:border-blue-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">
                    Diastolic BP (optional)
                  </label>
                  <input
                    type="number"
                    placeholder="e.g. 80"
                    value={manualDia}
                    onChange={(e) => setManualDia(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-hidden focus:border-blue-500"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3">
                <button
                  type="button"
                  onClick={() => setShowManualModal(false)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium rounded-xl transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingManual}
                  className="px-5 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-xl shadow-lg shadow-emerald-900/30 transition cursor-pointer disabled:opacity-50"
                >
                  {savingManual ? "Saving..." : "Save to MediTwin"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ==========================================================
          MODAL 2: Da Fit Setup Guide & Troubleshooting
      ========================================================== */}
      {showGuideModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4">
          <div className="bg-[#0d1322] border border-slate-700 rounded-3xl p-6 max-w-lg w-full shadow-2xl relative">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <span className="text-xl">📖</span>
                <h3 className="text-lg font-bold text-white">
                  Da Fit to Google Fit Sync Guide
                </h3>
              </div>
              <button
                onClick={() => setShowGuideModal(false)}
                className="text-slate-400 hover:text-white p-1 rounded-lg text-lg cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="mt-4 space-y-3.5 text-xs text-slate-300 leading-relaxed max-h-[70vh] overflow-y-auto pr-1">
              <div className="p-3 bg-blue-950/30 border border-blue-500/30 rounded-xl">
                <p className="font-semibold text-blue-300 mb-1">
                  1. Link Da Fit to Google Fit on your Phone
                </p>
                <ol className="list-decimal list-inside space-y-1 text-slate-300 pl-1">
                  <li>Open the <strong>Da Fit app</strong> on your phone.</li>
                  <li>Tap the <strong>Profile / Me</strong> icon (bottom right).</li>
                  <li>Tap <strong>Google Fit</strong> (or Third-Party Apps).</li>
                  <li>Select your Google account (<code className="text-blue-300">amrutha050605@gmail.com</code>) and grant all activity permissions.</li>
                </ol>
              </div>

              <div className="p-3 bg-emerald-950/30 border border-emerald-500/30 rounded-xl">
                <p className="font-semibold text-emerald-300 mb-1">
                  2. Force Da Fit to push today&apos;s data
                </p>
                <p className="text-slate-300">
                  On the Da Fit home screen, <strong>swipe down</strong> to refresh and sync with your watch over Bluetooth. Then open Google Fit on your phone once to verify steps are visible.
                </p>
              </div>

              <div className="p-3 bg-purple-950/30 border border-purple-500/30 rounded-xl">
                <p className="font-semibold text-purple-300 mb-1">
                  3. Direct Bluetooth PC Bridge (Optional)
                </p>
                <p className="text-slate-300">
                  You can also run our direct Bluetooth sync script on this PC:
                </p>
                <code className="block mt-1.5 p-2 bg-slate-900 rounded-lg text-indigo-300 font-mono text-[11px]">
                  python sync_urban_pro.py
                </code>
                <p className="mt-1 text-slate-400 text-[11px]">
                  This connects directly to your Urban Pro 2 watch via PC Bluetooth to stream heart rate in real-time.
                </p>
              </div>

              <div className="p-3 bg-amber-950/30 border border-amber-500/30 rounded-xl">
                <p className="font-semibold text-amber-300 mb-1">
                  💡 Note on Da Fit Sleep, Heart Rate & Blood Oxygen
                </p>
                <p className="text-slate-300">
                  Da Fit automatically pushes daily step counts to Google Fit. For continuous heart rate, sleep duration, blood pressure, and blood oxygen (SpO2), use the <strong>Da Fit Quick Log</strong> button anytime to sync your watch readings in 5 seconds!
                </p>
              </div>
            </div>

            <div className="flex justify-end pt-4 border-t border-slate-800 mt-4">
              <button
                onClick={() => setShowGuideModal(false)}
                className="px-5 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-semibold cursor-pointer"
              >
                Got It
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==========================================================
          MODAL 3: Google Fit API Configuration
      ========================================================== */}
      {showConfigModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4">
          <div className="bg-[#0d1322] border border-slate-700 rounded-3xl p-6 max-w-lg w-full shadow-2xl relative">
            <div className="flex items-center justify-between pb-4 border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <span className="text-xl">⚙️</span>
                <h3 className="text-lg font-bold text-white">
                  Google Fit OAuth Configuration
                </h3>
              </div>
              <button
                onClick={() => setShowConfigModal(false)}
                className="text-slate-400 hover:text-white p-1 rounded-lg text-lg cursor-pointer"
              >
                ✕
              </button>
            </div>

            <p className="text-xs text-slate-400 mt-3 mb-4 leading-relaxed">
              Google Cloud Console OAuth 2.0 Client credentials:
            </p>

            <form onSubmit={handleSaveCredentials} className="space-y-3.5">
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  Google Client ID
                </label>
                <input
                  type="text"
                  placeholder="e.g. 123456789-xxxxxx.apps.googleusercontent.com"
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  required
                  className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-hidden focus:border-blue-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  Google Client Secret
                </label>
                <input
                  type="password"
                  placeholder="GOCSPX-xxxxxxxxxxxxxxxx"
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.target.value)}
                  className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-hidden focus:border-blue-500"
                />
              </div>

              <div className="p-3 bg-slate-900/80 border border-slate-800 rounded-xl text-[11px] text-slate-400 space-y-1">
                <p className="font-semibold text-slate-300">Authorized Redirect URI to add in Google Console:</p>
                <code className="text-blue-400 block break-all font-mono">
                  {window.location.origin}/integrations/google-fit/callback
                </code>
              </div>

              {configSuccess && (
                <p className="text-xs text-emerald-400 font-semibold">{configSuccess}</p>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowConfigModal(false)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium rounded-xl transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingCreds}
                  className="px-5 py-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold rounded-xl shadow-lg shadow-blue-600/30 transition cursor-pointer disabled:opacity-50"
                >
                  {savingCreds ? "Saving..." : "Save Credentials"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default WearableSyncCard;
