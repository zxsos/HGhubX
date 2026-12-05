import { useEffect, useId, useRef, useState } from "react";
import { api, isMobile } from "../../shared/api/api";
import type { User } from "../../shared/api/types";
import { useAccount, useLoginModal, useSourceState, useToast } from "../../shared/model/store";
import { saveCredential } from "../../shared/model/accountData";
import { DialogHeader, Modal, Sheet } from "../../shared/ui/ui";
import { Button, Form, Input, SegmentedControl } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { IEye, IEyeOff, ILogin } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";

export default function LoginModal() {
  const { user, setUser, accountScope } = useAccount();
  const { loginOpen, setLoginOpen } = useLoginModal();
  const { lineEpoch } = useSourceState();
  const toast = useToast();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const pending = useRef(false);
  const mounted = useRef(true);
  const context = useRef({ accountScope, lineEpoch });
  context.current = { accountScope, lineEpoch };
  const requestEpoch = useRef(0);
  const errorId = useId();
  const passwordId = useId();
  useEffect(() => {
    mounted.current = true;
    const invalidate = () => { requestEpoch.current++; };
    window.addEventListener("hg:line-changed", invalidate);
    window.addEventListener("hg:proxy-changed", invalidate);
    return () => {
      mounted.current = false;
      window.removeEventListener("hg:line-changed", invalidate);
      window.removeEventListener("hg:proxy-changed", invalidate);
    };
  }, []);
  useEffect(() => {
    if (!loginOpen) { setPassword(""); setShowPassword(false); setErr(""); }
    else if (user?.username) { setMode("login"); setUsername(prev => prev || user.username); }
  }, [loginOpen, user?.username]);
  const title = mode === "login" ? tr("account.signInToHghubx") : tr("account.createHghubxAccount");
  const close = () => {
    if (pending.current) return;
    setLoginOpen(false);
  };
  const submit = async () => {
    // A ref locks synchronously: two submit events can arrive before React paints disabled.
    if (pending.current) return;
    if (!username.trim() || !password) { setErr(tr("account.pleaseEnterYourUsernameAndPassword")); return; }
    pending.current = true;
    setBusy(true); setErr("");
    const started = context.current;
    const epoch = requestEpoch.current;
    try {
      const result = mode === "login" ? await api.login(username.trim(), password) : await api.register(username.trim(), password, email.trim());
      if (!mounted.current) return;
      if (epoch !== requestEpoch.current || started.accountScope !== context.current.accountScope || started.lineEpoch !== context.current.lineEpoch) {
        setErr(tr("account.accountOrLineChangedPleaseSign"));
        return;
      }
      saveCredential(username.trim(), password, result.user.id, result.origin);
      setUser(result.user as User, result.origin); setPassword(""); setLoginOpen(false);
      toast(mode === "login" ? tr("account.welcomeBack", result.user?.nickname || username) : tr("account.accountCreated"), "ok");
    } catch (error) { if (mounted.current) setErr(error instanceof Error ? error.message : tr("account.actionFailedPleaseRetry")); }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  };
  const content = (
    <div className="flex flex-col min-h-0">
      <DialogHeader
        leading={<span className="ios-setting-icon" aria-hidden="true"><ILogin size={18} /></span>}
        title={title}
        onClose={close}
        closeLabel={tr("account.closeLogin")}
        closeDisabled={busy}
      />
      <div className="ios-auth !pt-4">
        <p className="ios-description !mt-0">{tr("account.signInToSyncAccountFavorites")}</p>
        <SegmentedControl className="ios-auth-tabs" aria-label={tr("account.accountActions")} activeIndex={mode === "login" ? 0 : 1}>
          {([ ["login", tr("account.signIn2")], ["register", tr("account.signUp")] ] as const).map(([key, label]) => <Button key={key}
            disabled={busy} aria-pressed={mode === key} onClick={() => { if (!pending.current) { setMode(key); setErr(""); setShowPassword(false); } }}>{label}</Button>)}
        </SegmentedControl>
        <Form className="ios-auth-form" aria-busy={busy} onSubmit={event => { event.preventDefault(); void submit(); }}>
          <label className="ios-field"><span>{tr("account.username")}</span><Input aria-label={tr("account.username")} data-autofocus autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} readOnly={busy} name="username" placeholder={tr("account.enterUsername")} value={username}
            onChange={event => setUsername(event.target.value)} aria-invalid={!!err} aria-describedby={err ? errorId : undefined} /></label>
          <div className="ios-field"><span id={passwordId}>{tr("account.password")}</span><div className="relative">
            <Input aria-label={tr("account.password")} aria-labelledby={passwordId} autoComplete={mode === "login" ? "current-password" : "new-password"} name="password" type={showPassword ? "text" : "password"} readOnly={busy}
              style={{ paddingRight: isMobile ? 56 : 42 }} placeholder={tr("account.enterPassword")} value={password} onChange={event => setPassword(event.target.value)} aria-invalid={!!err} aria-describedby={err ? errorId : undefined} />
            <Button
              type="button"
              className={
                isMobile
                  ? "absolute right-1 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-11 h-11 min-w-11 min-h-11 p-0 border-0 rounded-full bg-transparent shadow-none text-mut hover:text-on"
                  : "absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-8 h-8 min-w-8 min-h-8 rounded-lg border-0 bg-transparent shadow-none text-mut hover:bg-[var(--p-hover)] hover:text-on"
              }
              aria-label={showPassword ? tr("account.hidePassword") : tr("account.showPassword")}
              aria-pressed={showPassword} disabled={busy} onClick={() => setShowPassword(value => !value)}>
              {showPassword ? <IEyeOff size={isMobile ? 20 : 16} /> : <IEye size={isMobile ? 20 : 16} />}
            </Button>
          </div></div>
          {mode === "register" && <label className="ios-field"><span>{tr("account.email")}{" "}<small>{tr("account.optional")}</small></span><Input aria-label={tr("account.email")} type="email" autoComplete="email" readOnly={busy} name="email"
            placeholder={tr("account.forAccountRecoveryContact")} value={email} onChange={event => setEmail(event.target.value)} /></label>}
          {err && <p id={errorId} role="alert" className="ios-field-error">{err}</p>}
          <Button variant="primary" className="ios-auth-submit" type="submit" disabled={busy}>
            {busy && <Loader className="size-5" />}{busy ? tr("account.processing") : mode === "login" ? tr("account.signIn2") : tr("account.createAccount")}
          </Button>
        </Form>
        <p className="ios-description ios-auth-note">{tr("account.signInIsBoundToThe")}</p>
      </div>
    </div>
  );
  return isMobile ? <Sheet open={loginOpen} onClose={close} label={title} avoidNativeKeyboard dismissible={!busy}>{content}</Sheet>
    : <Modal open={loginOpen} onClose={close} label={title} width={440} dismissible={!busy}>{content}</Modal>;
}
