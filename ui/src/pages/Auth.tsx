import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "@/lib/router";
import { authApi } from "../api/auth";
import { healthApi, type HealthStatus } from "../api/health";
import { describeError } from "../api/errors";
import { CloudSignIn } from "@/components/CloudSignIn";
import { clearCloudSignInAttempt } from "@/lib/cloud-sign-in";
import { tenantSignInReturnPath } from "@/lib/cloudLinks";
import { isPuqiUCompanyPath } from "@/lib/company-routes";
import { queryKeys } from "../lib/queryKeys";
import { getRememberedInvitePath } from "../lib/invite-memory";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AsciiArtAnimation } from "@/components/AsciiArtAnimation";
import { PaperclipLoading } from "@/components/AnimatedPaperclipIcon";
import { ThemeToggle } from "@/components/ThemeToggle";
import { PaperclipLockup } from "../components/PaperclipLockup";
import { QueryErrorState } from "../components/QueryView";

type AuthMode = "sign_in" | "sign_up";

function puqiAuthError(error: unknown, mode: AuthMode) {
  const { code, status } = (error ?? {}) as { code?: string; status?: number };
  if (status === 429) return "尝试次数较多，请稍后再试。";
  if (error instanceof TypeError || (status && status >= 500)) return "暂时无法连接 B-Project，请稍后重试。";
  if (mode === "sign_in") return "登录失败，请检查邮箱和密码。";
  if (code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL" || code === "USER_ALREADY_EXISTS") {
    return "这个邮箱已注册，请切换到登录。";
  }
  return "注册失败，请检查邮箱和密码。已有账号可直接登录。";
}

export function AuthPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [requestedMode, setMode] = useState<AuthMode>("sign_in");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const errorId = "auth-error";

  const healthQuery = useQuery({
    queryKey: queryKeys.health,
    queryFn: () => healthApi.get(),
    refetchOnMount: "always",
  });
  const sessionQuery = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    refetchOnMount: "always",
  });
  const { data: session, isLoading: isSessionLoading, error: sessionError } = sessionQuery;
  const puqi = healthQuery.data?.puqiWorkspace === true;
  // A personal invite travels only with this visit. A previous visitor's
  // remembered Paperclip link must never redirect a Puqi login.
  const nextPath = useMemo(() => {
    const path = tenantSignInReturnPath(searchParams.get("next") || (!puqi && getRememberedInvitePath()) || "/");
    // The company-aware navigator treats lowercase /u/:slug as a profile.
    return puqi && isPuqiUCompanyPath(path) ? path.replace(/^\/u\//, "/U/") : path;
  }, [searchParams, puqi]);
  const checked = healthQuery.isFetchedAfterMount && sessionQuery.isFetchedAfterMount;
  const signUpDisabled = healthQuery.data?.signUpDisabled === true;
  const mode = signUpDisabled ? "sign_in" : requestedMode;
  useEffect(() => {
    if (signUpDisabled && requestedMode === "sign_up") {
      setMode("sign_in");
      setName("");
      setPassword("");
      setError(null);
    }
  }, [signUpDisabled, requestedMode]);
  // One boot-time answer for the sign-in page: an outage stays on the loading
  // screen, and a no-data failure gets readable copy with Retry instead of a
  // raw error line so a transient blip cannot be mistaken for self-hosted mode.

  const bootError = healthQuery.error ?? sessionError;

  const bootRefetching = healthQuery.isFetching || sessionQuery.isFetching;

  const mutation = useMutation({
    mutationFn: async (submittedMode: AuthMode) => {
      if (submittedMode === "sign_in") {
        await authApi.signInEmail({ email: email.trim(), password });
        return;
      }
      // The health cache may change before React replaces an open sign-up form.
      const current = queryClient.getQueryState<HealthStatus>(queryKeys.health);
      const health = current?.data;
      if (current?.status !== "success" || current.isInvalidated || current.fetchStatus !== "idle" ||
          health?.status !== "ok" || health.cloud || health.signUpDisabled || (health.puqiWorkspace === true) !== puqi) {
        throw new Error("请私下联系实例管理员开通账号。");
      }
      await authApi.signUpEmail({
        name: name.trim(),
        email: email.trim(),
        password,
      });
    },
    onSuccess: async (_, submittedMode) => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.auth.session });
      await queryClient.invalidateQueries({ queryKey: queryKeys.health });
      // Finish resetting any previous login's reads before mounting an invite.
      // Its membership check waits for a fetch since mount.
      await queryClient.resetQueries({ queryKey: queryKeys.companies.all });
      if (!puqi) {
        navigate(nextPath, { replace: true });
      } else if (!queryClient.getQueryData(queryKeys.auth.session)) {
        setMode("sign_in");
        setPassword("");
        setError(submittedMode === "sign_up"
          ? "注册成功，未能自动登录。请使用刚注册的账号登录。"
          : "未能保持登录，请允许浏览器保存 Cookie 后重试。");
      }
    },
    onError: (err, submittedMode) => {
      setError(puqi ? puqiAuthError(err, submittedMode) : signUpDisabled
        ? "登录失败。请检查邮箱和密码后重试，仍无法登录时请联系实例管理员。"
        : describeError(err).body);
    },
  });

  useEffect(() => {
    if (checked && !bootError && session && (!puqi || !mutation.isPending)) {
      clearCloudSignInAttempt();
      navigate(nextPath, { replace: true });
    }
  }, [checked, bootError, session, puqi, mutation.isPending, navigate, nextPath]);

  const canSubmit =
    email.trim().length > 0 &&
    password.trim().length > 0 &&
    (mode === "sign_in" || (name.trim().length > 0 && password.trim().length >= 8));

  if (healthQuery.isPending || !checked || isSessionLoading || (session && !bootError)) {
    return (
      <div className="fixed inset-0 flex items-center justify-center">
        <PaperclipLoading className="min-h-0" />
      </div>
    );
  }
  // A health/session failure must not be mistaken for a self-hosted instance.
  if (bootError && puqi) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-4 px-6 text-sm">
        <p role="alert">暂时无法确认登录状态，请检查网络后重试。</p>
        <Button variant="outline" disabled={bootRefetching} onClick={() => {
          void healthQuery.refetch();
          void sessionQuery.refetch();
        }}>重试</Button>
      </div>
    );
  }
  if (bootError) {
    return (
      <QueryErrorState
        size="panel"
        className="p-6"
        error={bootError}
        action="check sign-in"
        onRetry={() => {
          void healthQuery.refetch();
          void sessionQuery.refetch();
        }}
        retrying={bootRefetching}
      />
    );
  }

  if (healthQuery.data?.cloud) {
    return <CloudSignIn cloud={healthQuery.data.cloud} returnTo={nextPath} />;
  }

  const registering = mode === "sign_up";
  const invited = nextPath.startsWith("/invite/");
  const puqiDescription = invited
    ? registering ? "请用受邀邮箱注册。无需验证，注册后将返回邀请页。"
      : "请使用收到邀请的邮箱，登录后将返回邀请页。"
    : registering ? "无需验证邮箱，注册后自动登录。" : "使用邮箱和密码进入工作区。";

  return (
    <div className="fixed inset-0 flex bg-background">
      <div className="absolute top-4 right-4 z-10">
        <ThemeToggle />
      </div>
      <div className={puqi ? "flex w-full flex-col overflow-y-auto" : "w-full md:w-1/2 flex flex-col overflow-y-auto"}>
        <div className="w-full max-w-md mx-auto my-auto px-8 py-12">
          <div className="mb-8">
            <PaperclipLockup className="h-5 w-auto" />
          </div>

          <h1 className="text-xl font-semibold">
            {puqi ? (registering ? "注册 B-Project" : "登录 B-Project")
              : signUpDisabled ? "登录 B-Project" : mode === "sign_in" ? "Sign in to B-Project" : "Create your B-Project account"}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {puqi ? puqiDescription : signUpDisabled
              ? "请使用已开通的邮箱和密码登录。如需账号，请私下联系实例管理员开通。"
              : mode === "sign_in"
                ? "Use your email and password to access this instance."
                : "Create an account for this instance. Email confirmation is not required in v1."}
          </p>

          <form
            className="mt-6 space-y-4"
            method="post"
            action={mode === "sign_up" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email"}
            onSubmit={(event) => {
              event.preventDefault();
              if (mutation.isPending) return;
              if (!canSubmit) {
                setError(puqi && registering ? "请填写姓名、邮箱和至少 8 位密码。"
                  : puqi || signUpDisabled ? "请输入邮箱和密码。" : "Please fill in all required fields.");
                return;
              }
              mutation.mutate(mode);
            }}
          >
            {mode === "sign_up" && (
              <div>
                <label htmlFor="name" className="text-xs text-muted-foreground mb-1 block">{puqi ? "姓名" : "Name"}</label>
                <Input
                  id="name"
                  name="name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  autoComplete="name"
                  required
                  aria-required="true"
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                  autoFocus
                />
              </div>
            )}
            <div>
              <label htmlFor="email" className="text-xs text-muted-foreground mb-1 block">{puqi || signUpDisabled ? "邮箱" : "Email"}</label>
              <Input
                id="email"
                name="email"
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                autoComplete="username"
                required
                aria-required="true"
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errorId : undefined}
                autoFocus={mode === "sign_in"}
              />
            </div>
            <div>
              <label htmlFor="password" className="text-xs text-muted-foreground mb-1 block">{puqi || signUpDisabled ? "密码" : "Password"}</label>
              <Input
                id="password"
                name="password"
                type="password"
                placeholder={puqi && registering ? "至少 8 位" : undefined}
                minLength={puqi && registering ? 8 : undefined}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete={mode === "sign_in" ? "current-password" : "new-password"}
                required
                aria-required="true"
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errorId : undefined}
              />
            </div>
            {error && (
              <p id={errorId} role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
            <Button
              type="submit"
              disabled={mutation.isPending}
              aria-disabled={!canSubmit || mutation.isPending}
              className={`w-full ${!canSubmit && !mutation.isPending ? "opacity-50" : ""}`}
            >
              {puqi && registering ? (mutation.isPending ? "正在注册…" : "注册并登录") : puqi || signUpDisabled
                ? (mutation.isPending ? "正在登录…" : "登录")
                : mutation.isPending ? "Working…" : mode === "sign_in" ? "Sign In" : "Create Account"}
            </Button>
          </form>

          {!signUpDisabled && (
            <div className="mt-5 text-sm text-muted-foreground">
              {puqi ? (registering ? "已有账号？" : "还没有账号？")
                : mode === "sign_in" ? "Need an account?" : "Already have an account?"}{" "}
              <button
                type="button"
                disabled={mutation.isPending}
                className="font-medium text-foreground underline underline-offset-2"
                onClick={() => {
                  setError(null);
                  if (puqi) setPassword("");
                  setMode(mode === "sign_in" ? "sign_up" : "sign_in");
                }}
              >
                {puqi ? (registering ? "去登录" : "注册账号") : mode === "sign_in" ? "Create one" : "Sign in"}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Right half — ASCII art animation (hidden on mobile) */}
      {!puqi && <div className="hidden md:block w-1/2 overflow-hidden">
        <AsciiArtAnimation />
      </div>}
    </div>
  );
}
