import { useState } from "react";
import { useLocalSearchParams } from "expo-router";
import { KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useAuth } from "@/context/AuthContext";
import { ApiError } from "@/lib/api";
import { colors } from "@/lib/theme";

type Mode = "login" | "join" | "password";

export default function LoginScreen() {
  const { login, startOnboarding, finishOnboarding } = useAuth();
  const params = useLocalSearchParams<{ join?: string }>();
  const [mode, setMode] = useState<Mode>(params.join ? "join" : "login");
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [quoNumber, setQuoNumber] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [onboardingToken, setOnboardingToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function onLogin() {
    setSubmitting(true);
    setError(null);
    try {
      await login(identifier.trim(), password);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not sign in. Is the API running?");
    } finally {
      setSubmitting(false);
    }
  }

  async function onJoin() {
    setSubmitting(true);
    setError(null);
    try {
      const started = await startOnboarding({ name: name.trim(), quoNumber: quoNumber.trim(), inviteCode: inviteCode.trim() });
      setOnboardingToken(started.onboardingToken);
      setQuoNumber(started.quoNumber);
      setMode("password");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not check that invite.");
    } finally {
      setSubmitting(false);
    }
  }

  async function onPassword() {
    setSubmitting(true);
    setError(null);
    try {
      const done = await finishOnboarding(onboardingToken, password);
      if (done.pending) {
        setNotice(done.message || "Waiting for an admin to approve this account.");
        setMode("login");
        setIdentifier(quoNumber);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create the account.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <KeyboardAvoidingView style={styles.page} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <View style={styles.hero}>
        <Text style={styles.sheet}>APEX DRAFTING</Text>
        <Text style={styles.wordmark}>{mode === "login" ? "Sign in" : "Join the desk"}</Text>
        <Text style={styles.tag}>Employee app. Your Quo number, your leads, your name on the texts.</Text>
      </View>
      <View style={styles.card}>
        {mode === "login" ? (
          <>
            <Text style={styles.label}>Quo number, name, or email</Text>
            <TextInput value={identifier} onChangeText={setIdentifier} autoCapitalize="none" style={styles.input} placeholder="435-990-3556 or Jared" placeholderTextColor={colors.muted} />
            <Text style={styles.label}>Password</Text>
            <TextInput value={password} onChangeText={setPassword} secureTextEntry style={styles.input} placeholder="Password" placeholderTextColor={colors.muted} />
          </>
        ) : null}
        {mode === "join" ? (
          <>
            <Text style={styles.label}>Your name</Text>
            <TextInput value={name} onChangeText={setName} style={styles.input} placeholder="Alex Rivera" placeholderTextColor={colors.muted} />
            <Text style={styles.label}>Your Quo number</Text>
            <TextInput value={quoNumber} onChangeText={setQuoNumber} keyboardType="phone-pad" style={styles.input} placeholder="801-555-0100" placeholderTextColor={colors.muted} />
            <Text style={styles.label}>Invite code</Text>
            <TextInput value={inviteCode} onChangeText={setInviteCode} autoCapitalize="none" style={styles.input} placeholder="Invite code" placeholderTextColor={colors.muted} />
          </>
        ) : null}
        {mode === "password" ? (
          <>
            <Text style={styles.tag}>Quo line {quoNumber} is in the workspace. Create a password to finish.</Text>
            <Text style={styles.label}>Password</Text>
            <TextInput value={password} onChangeText={setPassword} secureTextEntry style={styles.input} placeholder="At least 8 characters" placeholderTextColor={colors.muted} />
          </>
        ) : null}
        {notice ? <Text style={styles.notice}>{notice}</Text> : null}
        {error ? <Text style={styles.error}>{error}</Text> : null}
        <Pressable
          onPress={mode === "login" ? onLogin : mode === "join" ? onJoin : onPassword}
          disabled={submitting}
          style={({ pressed }) => [styles.cta, pressed && { opacity: 0.85 }]}
        >
          <Text style={styles.ctaText}>
            {submitting ? "Working…" : mode === "login" ? "Sign in" : mode === "join" ? "Check invite" : "Create password and sign in"}
          </Text>
        </Pressable>
        <Pressable
          onPress={() => {
            setError(null);
            setMode(mode === "login" ? "join" : "login");
          }}
        >
          <Text style={styles.switch}>{mode === "login" ? "New employee? Join with an invite code" : "Already have a password? Sign in"}</Text>
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.navy, justifyContent: "center", padding: 20 },
  hero: { marginBottom: 18 },
  sheet: { color: colors.brass, letterSpacing: 2, fontSize: 12, fontWeight: "700" },
  wordmark: { color: colors.paper, fontSize: 36, fontWeight: "700", marginTop: 6 },
  tag: { color: "#D5DDE6", marginTop: 8, lineHeight: 20 },
  card: { backgroundColor: colors.paper, borderRadius: 16, padding: 16 },
  label: { color: colors.muted, fontSize: 12, fontWeight: "700", letterSpacing: 0.6, textTransform: "uppercase", marginBottom: 6, marginTop: 8 },
  input: { borderWidth: 1, borderColor: colors.line, backgroundColor: colors.white, borderRadius: 10, padding: 12, fontSize: 16, color: colors.ink },
  cta: { backgroundColor: colors.navy, borderRadius: 12, padding: 14, marginTop: 16, alignItems: "center" },
  ctaText: { color: colors.paper, fontWeight: "700" },
  error: { color: colors.danger, marginTop: 10 },
  notice: { color: colors.navy, marginTop: 10 },
  switch: { color: colors.brassDark, marginTop: 14, fontWeight: "700", textAlign: "center" },
});
