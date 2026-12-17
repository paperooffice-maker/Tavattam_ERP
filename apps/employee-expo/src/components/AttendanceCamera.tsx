import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, AppState, Image, Linking, Modal, Pressable, SafeAreaView, StyleSheet, Text, View } from "react-native";
import { Camera, CameraView } from "expo-camera";
import * as FileSystem from "expo-file-system";
import * as Location from "expo-location";
import { verifyAttendanceCaptureApi } from "../api/endpoints";
import type { AttendanceLocationMode, AttendancePunchAction, AttendancePunchEvidence, AttendanceSelfie } from "../types/api";

export const attendancePunchLabel: Record<AttendancePunchAction, string> = {
  "check-in": "Check In",
  "check-out": "Check Out",
  "overtime-start": "Start OT",
  "overtime-stop": "Stop OT",
};

export interface AttendanceCaptureRequest {
  action: AttendancePunchAction;
  attendanceId?: string;
  location: AttendanceLocationMode;
  selfie: boolean;
}

interface Props {
  request: AttendanceCaptureRequest;
  onClose: () => void;
  onConfirm: (evidence: AttendancePunchEvidence, photo?: AttendanceSelfie) => Promise<void>;
}

type LocationState = {
  status: string;
  evidence?: AttendancePunchEvidence;
  accepted?: boolean;
  place?: string;
  permissionDenied?: boolean;
};

const discardPhoto = (photo?: AttendanceSelfie | null) => {
  if (photo?.uri.startsWith("file://")) void FileSystem.deleteAsync(photo.uri, { idempotent: true }).catch(() => {});
};

const refreshLocationMs = 20_000;
const confirmationFreshnessMs = 30_000;

function freshEvidence(evidence?: AttendancePunchEvidence) {
  return !evidence?.observedAt || Date.now() - Date.parse(evidence.observedAt) < confirmationFreshnessMs;
}

async function locate(): Promise<Location.LocationObject> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Highest }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("GPS is taking longer than expected.")), 12_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function AttendanceCamera({ request, onClose, onConfirm }: Props) {
  const camera = useRef<CameraView>(null);
  const mounted = useRef(true);
  const currentPhoto = useRef<AttendanceSelfie | null>(null);
  const capturing = useRef(false);
  const submitting = useRef(false);
  const [cameraAllowed, setCameraAllowed] = useState<boolean>();
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState("");
  const [facing, setFacing] = useState<"front" | "back">("front");
  const [photo, setPhoto] = useState<AttendanceSelfie | null>(null);
  const [isCapturing, setIsCapturing] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [location, setLocation] = useState<LocationState>({ status: request.location === "OFF" ? "Checking verification…" : "Finding your location…" });
  const [locationRefresh, setLocationRefresh] = useState(0);
  const permissionPrompt = useRef<Promise<void>>();
  const locationAsked = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; discardPhoto(currentPhoto.current); };
  }, []);

  useEffect(() => {
    if (!request.selfie) return;
    let disposed = false;
    const initialize = async (ask: boolean) => {
      try {
        let permission = await Camera.getCameraPermissionsAsync();
        if (disposed) return;
        if (!permission.granted && permission.canAskAgain && ask) permission = await Camera.requestCameraPermissionsAsync();
        if (!disposed) {
          setCameraAllowed(permission.granted);
          setCameraError(permission.granted ? "" : "Allow camera access to capture your selfie.");
        }
      } catch {
        if (!disposed) setCameraError("The front camera could not be opened.");
      }
    };
    // Existing location permission can be used immediately. If both OS prompts
    // are needed, wait for the camera prompt before asking for location.
    permissionPrompt.current = initialize(true);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void initialize(false);
    });
    return () => { disposed = true; subscription.remove(); };
  }, [request.selfie]);

  useEffect(() => {
    let disposed = false;
    let checking = false;
    let denied = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      if (disposed || checking) return;
      if (submitting.current) {
        timer = setTimeout(() => void check(), 1000);
        return;
      }
      checking = true;
      clearTimeout(timer);
      setLocation((previous) => previous.accepted && !freshEvidence(previous.evidence)
        ? { ...previous, status: "Refreshing your location…", accepted: false } : previous);
      const evidence: AttendancePunchEvidence = { attendanceId: request.attendanceId };
      let permissionDenied = false;
      let retry = true;
      try {
        if (request.location !== "OFF") {
          try {
            let permission = await Location.getForegroundPermissionsAsync();
            if (!permission.granted && permission.canAskAgain && !locationAsked.current) {
              locationAsked.current = true;
              await permissionPrompt.current;
              if (disposed) return;
              permission = await Location.requestForegroundPermissionsAsync();
            }
            if (!permission.granted) {
              permissionDenied = true;
              throw new Error("Allow location access to record attendance.");
            }
            const reading = await locate();
            const { latitude, longitude, accuracy } = reading.coords;
            if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 ||
                Math.abs(longitude) > 180 || (!latitude && !longitude) || accuracy === null || !Number.isFinite(accuracy) || accuracy <= 0) {
              throw new Error("GPS accuracy is unavailable. Move to an open area.");
            }
            const observedAt = new Date(reading.timestamp).toISOString();
            if (!freshEvidence({ observedAt })) throw new Error("Waiting for a fresh GPS reading…");
            Object.assign(evidence, { latitude, longitude, accuracy, observedAt });
          } catch (cause) {
            if (request.location === "REQUIRED") throw cause;
          }
        }
        if (disposed) return;
        const result = await verifyAttendanceCaptureApi(request.action, evidence);
        if (disposed) return;
        if (!result.ok || !result.data?.verified) {
          retry = ![401, 404, 409, 426, 429].includes(result.status);
          throw new Error(result.error || "Attendance verification could not be completed.");
        }
        denied = false;
        const accepted: LocationState = { accepted: true, status: result.data.statusLabel,
          evidence, place: result.data.authorizedLocationName ?? undefined };
        setLocation(accepted);
        if (evidence.latitude !== undefined && evidence.longitude !== undefined) {
          void Location.reverseGeocodeAsync({ latitude: evidence.latitude, longitude: evidence.longitude }).then(([address]) => {
            if (!address || disposed) return;
            const place = [...new Set([address.street, address.district, address.city].filter(Boolean))].join(", ");
            if (place) setLocation((previous) => previous.evidence === evidence
              ? { ...previous, place, evidence: { ...evidence, address: place } } : previous);
          }).catch(() => {});
        }
        if (evidence.observedAt) {
          timer = setTimeout(() => void check(), refreshLocationMs);
        }
      } catch (cause) {
        if (disposed) return;
        denied = permissionDenied;
        setLocation({ status: cause instanceof Error ? cause.message : "Location could not be verified.",
          evidence, permissionDenied });
        if (!permissionDenied && retry) timer = setTimeout(() => void check(), 8_000);
      } finally {
        checking = false;
      }
    };
    void check();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && denied) void check();
    });
    return () => { disposed = true; clearTimeout(timer); subscription.remove(); };
  }, [request.action, request.attendanceId, request.location, locationRefresh]);

  const capture = async () => {
    if (!camera.current || !cameraReady || capturing.current) return;
    capturing.current = true;
    setIsCapturing(true);
    setError("");
    try {
      const picture = await camera.current.takePictureAsync({ quality: 0.7 });
      if (!picture?.uri) throw new Error("Could not capture a selfie. Try again.");
      const next = { uri: picture.uri, mimeType: "image/jpeg", fileName: "attendance.jpg" };
      if (!mounted.current) { discardPhoto(next); return; }
      currentPhoto.current = next;
      setPhoto(next);
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : "Could not capture a selfie.");
    } finally {
      capturing.current = false;
      if (mounted.current) setIsCapturing(false);
    }
  };

  const canConfirm = Boolean((!request.selfie || photo) && location.accepted && freshEvidence(location.evidence));
  const confirm = async () => {
    if (submitting.current || !location.accepted || (request.selfie && !currentPhoto.current)) return;
    if (!freshEvidence(location.evidence)) {
      setLocation({ status: "Refreshing your location…" });
      setLocationRefresh((value) => value + 1);
      return;
    }
    submitting.current = true;
    setIsSubmitting(true);
    setError("");
    try {
      await onConfirm(location.evidence ?? {}, currentPhoto.current ?? undefined);
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : "Attendance could not be saved. Try again.");
    } finally {
      submitting.current = false;
      if (mounted.current) {
        setIsSubmitting(false);
        if (!freshEvidence(location.evidence)) {
          setLocation({ status: "Refreshing your location…" });
          setLocationRefresh((value) => value + 1);
        }
      }
    }
  };

  const retake = () => {
    if (submitting.current) return;
    discardPhoto(currentPhoto.current);
    currentPhoto.current = null;
    setPhoto(null);
    setCameraReady(false);
    setError("");
  };
  const close = () => { if (!submitting.current) onClose(); };
  const gps = location.evidence;
  const currentLocation = location.place ?? (gps?.latitude !== undefined && gps.longitude !== undefined
    ? `${gps.latitude.toFixed(5)}, ${gps.longitude.toFixed(5)}` : request.location === "OFF" ? "GPS not required" :
      location.accepted ? "GPS not used" : "Awaiting GPS");

  return (
    <Modal visible animationType="slide" presentationStyle="fullScreen" onRequestClose={close}>
      <SafeAreaView style={styles.safe}>
        <View style={styles.body}>
          <View style={styles.header}>
            <View>
              <Text style={styles.context}>{photo ? "Review photo" : "My Attendance"}</Text>
              <Text accessibilityRole="header" style={styles.title}>{photo ? "Confirm attendance" : attendancePunchLabel[request.action]}</Text>
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Close camera" disabled={isSubmitting} onPress={close}
              style={[styles.close, isSubmitting && styles.disabled]}>
              <Text style={styles.closeText}>×</Text>
            </Pressable>
          </View>

          {request.selfie && <View style={styles.preview}>
            {photo ? <Image accessibilityLabel="Captured selfie" source={{ uri: photo.uri }} resizeMode="contain" style={styles.fill} />
              : cameraAllowed && !cameraError ? <>
                <CameraView ref={camera} style={styles.fill} facing={facing} mode="picture"
                  onCameraReady={() => setCameraReady(true)}
                  onMountError={() => { setCameraReady(false); setCameraError("The front camera could not be opened."); }} />
                <View pointerEvents="none" style={styles.guideLayer}>
                  <View style={styles.guide} />
                  <Text style={styles.guideText}>Position your face inside the guide</Text>
                </View>
                <Pressable accessibilityRole="button" accessibilityLabel="Switch camera" onPress={() => {
                  setCameraReady(false);
                  setFacing((value) => value === "front" ? "back" : "front");
                }} style={styles.flipButton}>
                  <Text style={styles.flipText}>↻</Text>
                </Pressable>
              </> : <View style={styles.previewMessage}>
                {cameraError ? <>
                  <Text style={styles.cameraMessage}>{cameraError}</Text>
                  {cameraAllowed === false && <Pressable accessibilityRole="button" onPress={() => void Linking.openSettings()}>
                    <Text style={styles.cameraLink}>Open Settings</Text>
                  </Pressable>}
                </> : <ActivityIndicator color="#FFFFFF" />}
              </View>}
          </View>}

          <View style={styles.locationCard} accessibilityLiveRegion="polite">
            <View style={styles.statusRow}>
              <View style={[styles.dot, location.accepted && styles.verifiedDot]} />
              <Text style={[styles.status, location.accepted && styles.verified]}>{location.status}</Text>
            </View>
            <View style={styles.details}>
              <View style={styles.place}>
                <Text style={styles.detailLabel}>Current location</Text>
                <Text numberOfLines={2} style={styles.detailValue}>{currentLocation}</Text>
              </View>
              <View>
                <Text style={styles.detailLabel}>GPS accuracy</Text>
                <Text style={styles.detailValue}>{gps?.accuracy === undefined ? "—" : `±${Math.round(gps.accuracy)} m`}</Text>
              </View>
            </View>
            {location.permissionDenied && <Pressable accessibilityRole="button" onPress={() => void Linking.openSettings()}>
              <Text style={styles.settingsLink}>Open Settings</Text>
            </Pressable>}
          </View>

          {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
          <View style={styles.actions}>
            {photo || !request.selfie ? <>
              {photo && <Pressable accessibilityRole="button" onPress={retake} disabled={isSubmitting} style={[styles.retake, isSubmitting && styles.disabled]}>
                <Text style={styles.retakeText}>Retake</Text>
              </Pressable>}
              <Pressable accessibilityRole="button" accessibilityLabel={`Confirm ${attendancePunchLabel[request.action]}`}
                accessibilityState={{ disabled: !canConfirm || isSubmitting, busy: isSubmitting }}
                disabled={!canConfirm || isSubmitting} onPress={() => void confirm()}
                style={[styles.confirm, !canConfirm && styles.disabled]}>
                {isSubmitting ? <ActivityIndicator color="#FFFFFF" /> : <Text style={styles.confirmText}>{photo ? "Use Photo" : "Confirm"}</Text>}
              </Pressable>
            </> : <Pressable accessibilityRole="button" accessibilityLabel="Capture selfie" disabled={!cameraReady || isCapturing}
              onPress={() => void capture()} style={[styles.shutter, (!cameraReady || isCapturing) && styles.disabled]}>
              {isCapturing ? <ActivityIndicator color="#0052FF" /> : <View style={styles.shutterCenter} />}
            </Pressable>}
          </View>
          {isSubmitting && <Text accessibilityLiveRegion="polite" style={styles.saving}>Saving attendance…</Text>}
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: "#F5F8FC" },
  body: { flex: 1, gap: 12, padding: 16, paddingTop: 20 },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  context: { color: "#52647B", fontSize: 12, fontWeight: "600" },
  title: { color: "#17243B", fontSize: 24, fontWeight: "700", marginTop: 2 },
  close: { width: 44, height: 44, borderRadius: 22, backgroundColor: "#FFFFFF", alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: "#E2E8F0" },
  closeText: { color: "#17243B", fontSize: 28, lineHeight: 32 },
  preview: { width: "100%", aspectRatio: 3 / 4, maxHeight: 480, minHeight: 180, alignSelf: "center", overflow: "hidden", borderRadius: 18, backgroundColor: "#17243B" },
  fill: { ...StyleSheet.absoluteFillObject, width: "100%", height: "100%" },
  guideLayer: { ...StyleSheet.absoluteFillObject, justifyContent: "center", alignItems: "center", gap: 10 },
  guide: { width: "57%", height: "60%", borderRadius: 130, borderColor: "#FFFFFF", borderWidth: 2, borderStyle: "dashed" },
  guideText: { color: "#FFFFFF", backgroundColor: "#17243BCC", borderRadius: 10, paddingVertical: 5, paddingHorizontal: 9, fontSize: 12 },
  flipButton: { position: "absolute", top: 14, right: 14, width: 44, height: 44, borderRadius: 22, backgroundColor: "#17243BCC", alignItems: "center", justifyContent: "center" },
  flipText: { color: "#FFFFFF", fontSize: 25, lineHeight: 28 },
  previewMessage: { flex: 1, padding: 18, alignItems: "center", justifyContent: "center", gap: 12 },
  cameraMessage: { color: "#FFFFFF", textAlign: "center" },
  cameraLink: { color: "#C9DBFF", fontWeight: "700", padding: 5 },
  locationCard: { backgroundColor: "#FFFFFF", borderRadius: 12, borderWidth: 1, borderColor: "#DCE6F3", padding: 12, gap: 8 },
  statusRow: { flexDirection: "row", alignItems: "center", gap: 7 },
  dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: "#A46211" },
  verifiedDot: { backgroundColor: "#087858" },
  status: { flex: 1, color: "#754609", fontSize: 13, fontWeight: "700" },
  verified: { color: "#087858" },
  details: { flexDirection: "row", justifyContent: "space-between", gap: 10 },
  place: { flex: 1 },
  detailLabel: { color: "#52647B", fontSize: 11 },
  detailValue: { color: "#17243B", fontSize: 13, marginTop: 2, fontWeight: "600" },
  settingsLink: { color: "#0052FF", fontSize: 13, fontWeight: "700", paddingVertical: 3 },
  actions: { minHeight: 70, flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 16 },
  shutter: { width: 66, height: 66, borderRadius: 33, borderWidth: 2, borderColor: "#0052FF", backgroundColor: "#FFFFFF", justifyContent: "center", alignItems: "center" },
  shutterCenter: { width: 50, height: 50, borderRadius: 25, backgroundColor: "#0052FF" },
  confirm: { minWidth: 124, minHeight: 48, paddingHorizontal: 18, borderRadius: 24, backgroundColor: "#0052FF", alignItems: "center", justifyContent: "center" },
  confirmText: { color: "#FFFFFF", fontSize: 14, fontWeight: "700" },
  retake: { minHeight: 44, minWidth: 92, borderRadius: 24, backgroundColor: "#FFFFFF", borderWidth: 1, borderColor: "#C8D9F2", alignItems: "center", justifyContent: "center" },
  retakeText: { color: "#0052CC", fontSize: 14, fontWeight: "700" },
  disabled: { opacity: 0.42 },
  error: { color: "#B42318", fontSize: 13, textAlign: "center" },
  saving: { color: "#52647B", fontSize: 12, textAlign: "center" },
});
