import React from "react";
import { Linking, Text, View } from "react-native";
import { useFocusEffect } from "expo-router";
import { CONSENT_STATEMENT, SAMPLE_ADVICE } from "@/application/voiceConsent";
import { formatDate } from "@/application/labels";
import { canManage, useSession } from "@/application/session";
import { ScreenSection } from "@/components/primitives";
import { Button, Card, Field, Loading, Notice, Page, uiText } from "@/components/ui";
import {
  MAX_SECONDS,
  MIN_SECONDS,
  type MicRecording,
  type Sample,
  canPickFile,
  canRecord,
  pickAudioFile,
  startRecording,
  toSample,
} from "@/infrastructure/audio/voiceSample";
import { websiteUrl } from "@/config/website";
import type { PersonOut } from "@/infrastructure/api/types";

const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

function voiceStatus(p: PersonOut): string {
  if (p.voiceOutdated) return "Their voice needs to be recorded again (the way voices are measured changed).";
  if (p.enrolled) return `Ready: recognised in recordings (${p.sampleCount} samples).`;
  if (p.sampleCount > 0) return `${p.sampleCount} of ${p.samplesRequired} samples. Add ${p.samplesRequired - p.sampleCount} more.`;
  return "No voice samples yet.";
}

export default function People() {
  const { api, user } = useSession();
  const manager = canManage(user);
  const [people, setPeople] = React.useState<PersonOut[] | null>(null);
  const [name, setName] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [note, setNote] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [recording, setRecording] = React.useState<{ id: string; seconds: number } | null>(null);
  const [confirmRemove, setConfirmRemove] = React.useState<string | null>(null);
  const mic = React.useRef<MicRecording | null>(null);
  const timer = React.useRef<ReturnType<typeof setInterval> | null>(null);

  const load = React.useCallback(async () => {
    try {
      setPeople(await api.listPeople());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the people.");
    }
  }, [api]);

  useFocusEffect(
    React.useCallback(() => {
      void load();
      return () => {
        // Leaving the screen stops the microphone.
        mic.current?.cancel();
        mic.current = null;
        if (timer.current) clearInterval(timer.current);
        setRecording(null);
      };
    }, [load]),
  );

  const act = async (key: string, work: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    setNote(null);
    try {
      await work();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work.");
    } finally {
      setBusy(null);
    }
  };

  const send = (p: PersonOut, sample: Sample) =>
    act(`sample-${p.id}`, async () => {
      if (sample.seconds < MIN_SECONDS) throw new Error(`That is too short. Record at least ${MIN_SECONDS} seconds of speech.`);
      const result = await api.addVoiceSample(p.id, sample.wav);
      const cut = sample.trimmed ? ` Only the first ${MAX_SECONDS} seconds were used.` : "";
      setNote(
        result.enrolled
          ? `${p.displayName} is ready to be recognised.${cut}`
          : `Sample ${result.sampleCount} of ${result.samplesRequired} saved for ${p.displayName}.${cut}`,
      );
    });

  const stopRecording = async (p: PersonOut) => {
    const active = mic.current;
    mic.current = null;
    if (timer.current) clearInterval(timer.current);
    setRecording(null);
    if (!active) return;
    setBusy(`sample-${p.id}`);
    try {
      await send(p, await active.stop());
    } catch (e) {
      setBusy(null);
      setError(e instanceof Error ? e.message : "The recording could not be used.");
    }
  };

  const startMic = async (p: PersonOut) => {
    setError(null);
    setNote(null);
    try {
      mic.current = await startRecording();
    } catch {
      setError("The microphone could not be used. Allow it for this site in the browser, then try again.");
      return;
    }
    setRecording({ id: p.id, seconds: 0 });
    timer.current = setInterval(() => {
      setRecording((current) => {
        if (!current) return current;
        const seconds = current.seconds + 1;
        if (seconds >= MAX_SECONDS) void stopRecording(p);
        return { ...current, seconds };
      });
    }, 1000);
  };

  const upload = async (p: PersonOut) => {
    const file = await pickAudioFile();
    if (!file) return;
    setBusy(`sample-${p.id}`);
    try {
      await send(p, await toSample(await file.arrayBuffer()));
    } catch (e) {
      setBusy(null);
      setError(e instanceof Error ? e.message : "That file could not be used.");
    }
  };

  return (
    <Page title="Voices" subtitle="People the locket should recognise by their voice." back>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {note ? <Notice tone="success">{note}</Notice> : null}
      <Text style={uiText.secondary}>
        Add a person, record their agreement, then add a few voice samples. Their name then appears on the lines they speak in
        transcripts. A voice that matches nobody is shown as "Unknown speaker". Only numbers made from the samples are kept, never the
        recording of the sample.
      </Text>
      {!manager ? <Notice>Only managers and administrators can add or change voices.</Notice> : null}

      {manager ? (
        <>
          <ScreenSection>Add a person</ScreenSection>
          <Field label="Full name" value={name} onChangeText={setName} autoCapitalize="words" />
          <Button
            label="Add person"
            loading={busy === "add"}
            disabled={name.trim().length < 2}
            onPress={() =>
              act("add", async () => {
                await api.createPerson(name.trim());
                setName("");
              })
            }
          />
        </>
      ) : null}

      <ScreenSection>People</ScreenSection>
      {people === null ? <Loading /> : null}
      {people?.length === 0 ? <Text style={uiText.secondary}>Nobody yet.</Text> : null}
      {people?.map((p) => {
        const mine = recording?.id === p.id;
        const working = busy === `sample-${p.id}`;
        return (
          <Card key={p.id}>
            <Text style={uiText.strong}>{p.displayName}</Text>
            <Text style={uiText.muted}>
              {p.consentStatus === "granted"
                ? `Agreed ${p.consentRecordedAt ? formatDate(p.consentRecordedAt) : ""}`.trim()
                : p.consentStatus === "revoked"
                  ? "Agreement withdrawn"
                  : "Has not agreed yet"}
            </Text>
            <Text style={uiText.secondary}>{voiceStatus(p)}</Text>

            {manager && p.consentStatus !== "granted" ? (
              <View>
                <Text style={uiText.muted}>{CONSENT_STATEMENT}</Text>
                <Button
                  label={`${firstName(p.displayName)} has read this and agrees`}
                  loading={busy === `consent-${p.id}`}
                  onPress={() => act(`consent-${p.id}`, async () => void (await api.recordConsent(p.id, true, CONSENT_STATEMENT)))}
                />
              </View>
            ) : null}

            {manager && p.consentStatus === "granted" ? (
              <View>
                {p.sampleCount < p.samplesRequired ? <Text style={uiText.muted}>{SAMPLE_ADVICE}</Text> : null}
                {mine ? (
                  <>
                    <Text style={uiText.strong}>Recording… {recording?.seconds} s (stops by itself at {MAX_SECONDS} s)</Text>
                    <Button label="Stop and save" onPress={() => void stopRecording(p)} />
                    <Button
                      label="Cancel"
                      kind="secondary"
                      onPress={() => {
                        mic.current?.cancel();
                        mic.current = null;
                        if (timer.current) clearInterval(timer.current);
                        setRecording(null);
                      }}
                    />
                  </>
                ) : canRecord() ? (
                  <Button label="Record a sample" loading={working} disabled={recording !== null} onPress={() => void startMic(p)} />
                ) : (
                  <>
                    <Text style={uiText.muted}>
                      Voice samples are recorded in the phone's web browser (Chrome), where ASK is the same as here. Sign in
                      there, open People, and record.
                    </Text>
                    <Button
                      label="Open ASK in the browser to record"
                      kind="secondary"
                      onPress={() => void Linking.openURL(websiteUrl("/people")).catch(() => setError("The browser could not be opened."))}
                    />
                  </>
                )}
                {canPickFile() && !mine ? (
                  <Button
                    label="Add an audio file"
                    kind="secondary"
                    loading={working}
                    disabled={recording !== null}
                    onPress={() => void upload(p)}
                  />
                ) : null}
                <Button
                  label="Withdraw agreement and delete voice"
                  kind="danger"
                  loading={busy === `withdraw-${p.id}`}
                  onPress={() => act(`withdraw-${p.id}`, async () => void (await api.recordConsent(p.id, false)))}
                />
              </View>
            ) : null}

            {manager ? (
              <Button
                label={confirmRemove === p.id ? "Press again to remove this person" : "Remove person"}
                kind="danger"
                loading={busy === `remove-${p.id}`}
                onPress={() => {
                  if (confirmRemove !== p.id) return setConfirmRemove(p.id);
                  setConfirmRemove(null);
                  void act(`remove-${p.id}`, () => api.deletePerson(p.id));
                }}
              />
            ) : null}
          </Card>
        );
      })}
    </Page>
  );
}
