import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import api from "../services/api";

function GoogleFitCallback() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const [status, setStatus] = useState("Exchanging authorization code with Google...");
  const [error, setError] = useState("");

  useEffect(() => {
    const code = searchParams.get("code");
    const errorParam = searchParams.get("error");

    if (errorParam) {
      setError(`Google authorization was denied or failed: ${errorParam}`);
      return;
    }

    if (!code) {
      setError("No authorization code received from Google.");
      return;
    }

    const exchangeCode = async () => {
      try {
        setStatus("Securing Google Fit connection...");
        const response = await api.post("/google-fit/exchange", {
          code,
          redirectUri: `${window.location.origin}/integrations/google-fit/callback`,
        });

        if (response.data?.success) {
          setStatus("Performing initial synchronization of Steps & Sleep...");
          try {
            await api.post("/google-fit/sync", {});
          } catch (syncErr) {
            console.warn("Initial sync warning:", syncErr.message);
          }

          // Hard refresh back to dashboard so that status is immediately picked up
          setTimeout(() => {
            window.location.href = "/dashboard?fit_connected=true";
          }, 1000);
        } else {
          setError(response.data?.error || "Failed to link Google Fit account.");
        }
      } catch (err) {
        console.error("Exchange error:", err);
        setError(
          err.response?.data?.error ||
            err.response?.data?.message ||
            "Failed to complete Google Fit authentication."
        );
      }
    };

    exchangeCode();
  }, [searchParams, navigate]);

  return (
    <div className="min-h-screen bg-[#070a12] text-slate-100 flex items-center justify-center p-6">
      <div className="bg-[#0d1322] border border-slate-800 rounded-3xl p-8 max-w-md w-full shadow-2xl text-center">
        <div className="w-16 h-16 rounded-2xl bg-gradient-to-tr from-blue-600 to-emerald-500 mx-auto flex items-center justify-center text-3xl shadow-lg mb-5">
          ⌚
        </div>

        <h2 className="text-2xl font-bold text-white mb-2">Google Fit Bridge</h2>

        {error ? (
          <div className="mt-4">
            <div className="p-4 bg-red-950/40 border border-red-500/40 rounded-xl text-red-300 text-sm mb-5 text-left">
              <span className="font-semibold block mb-1">Authorization Failed</span>
              {error}
            </div>
            <button
              onClick={() => navigate("/dashboard")}
              className="px-5 py-2.5 bg-slate-800 hover:bg-slate-700 text-white rounded-xl text-sm font-medium transition cursor-pointer"
            >
              Back to Dashboard
            </button>
          </div>
        ) : (
          <div className="mt-4">
            <div className="flex items-center justify-center gap-3 text-slate-300 mb-4">
              <div className="w-5 h-5 border-2 border-emerald-400 border-t-transparent rounded-full animate-spin" />
              <span className="text-sm font-medium">{status}</span>
            </div>
            <p className="text-xs text-slate-500">
              Your Da Fit data will be automatically linked to your MediTwin Digital Twin.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

export default GoogleFitCallback;
