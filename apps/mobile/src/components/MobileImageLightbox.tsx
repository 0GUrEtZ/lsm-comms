import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Dimensions,
  Image,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { File, Paths } from "expo-file-system";
import { Ionicons } from "@expo/vector-icons";

interface MobileImageLightboxProps {
  visible: boolean;
  imageUrl: string | null;
  fileName?: string | null;
  onClose: () => void;
}

export function MobileImageLightbox({
  visible,
  imageUrl,
  fileName,
  onClose,
}: MobileImageLightboxProps) {
  const insets = useSafeAreaInsets();
  const [zoomed, setZoomed] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const lastTapRef = useRef(0);

  useEffect(() => {
    if (!visible) {
      setZoomed(false);
      setStatusMsg(null);
      setSharing(false);
    }
  }, [visible, imageUrl]);

  const { width, height } = Dimensions.get("window");

  const handleImagePress = () => {
    const now = Date.now();
    if (now - lastTapRef.current < 280) {
      setZoomed((prev) => !prev);
      lastTapRef.current = 0;
    } else {
      lastTapRef.current = now;
    }
  };

  const handleShareOrSave = async () => {
    if (!imageUrl || sharing) return;
    setSharing(true);
    setStatusMsg(null);
    try {
      const cleanName = (fileName || "image.jpg").replace(/[^a-zA-Z0-9._-]+/g, "_");
      const targetFile = new File(Paths.cache, `share-${Date.now()}-${cleanName}`);
      const downloaded = await File.downloadFileAsync(imageUrl, targetFile, { idempotent: true });
      await Share.share(
        Platform.OS === "ios"
          ? { url: downloaded.uri, message: fileName || undefined }
          : { message: fileName ? `${fileName}: ${imageUrl}` : imageUrl, url: downloaded.uri },
      );
    } catch {
      try {
        await Linking.openURL(imageUrl);
      } catch {
        setStatusMsg("Не удалось сохранить или поделиться изображением");
      }
    } finally {
      setSharing(false);
    }
  };

  return (
    <Modal
      visible={visible}
      transparent
      statusBarTranslucent
      animationType="fade"
      onRequestClose={onClose}
    >
      <View style={[styles.container, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        <View style={styles.topBar}>
          <Pressable
            hitSlop={8}
            style={({ pressed }) => [styles.iconBtn, pressed && { opacity: 0.72 }]}
            onPress={onClose}
          >
            <Ionicons name="close" size={24} color="#fff" />
          </Pressable>
          <Text style={styles.fileName} numberOfLines={1}>
            {fileName || "Изображение"}
          </Text>
          <Pressable
            hitSlop={8}
            style={({ pressed }) => [styles.iconBtn, pressed && { opacity: 0.72 }]}
            disabled={sharing || !imageUrl}
            onPress={() => void handleShareOrSave()}
          >
            {sharing ? (
              <ActivityIndicator size="small" color="#fff" />
            ) : (
              <Ionicons name="share-outline" size={22} color="#fff" />
            )}
          </Pressable>
        </View>

        {statusMsg && (
          <View style={styles.statusBanner}>
            <Text style={styles.statusText}>{statusMsg}</Text>
          </View>
        )}

        {imageUrl && (
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={styles.scrollContent}
            maximumZoomScale={4}
            minimumZoomScale={1}
            centerContent
            showsHorizontalScrollIndicator={false}
            showsVerticalScrollIndicator={false}
          >
            <Pressable onPress={handleImagePress}>
              <Image
                source={{ uri: imageUrl }}
                style={{
                  width: zoomed ? width * 1.65 : width,
                  height: zoomed ? height * 0.85 : height * 0.72,
                }}
                resizeMode="contain"
              />
            </Pressable>
          </ScrollView>
        )}

        <View style={styles.bottomHint}>
          <Pressable
            style={({ pressed }) => [styles.zoomToggleBtn, pressed && { opacity: 0.72 }]}
            onPress={() => setZoomed((z) => !z)}
          >
            <Ionicons name={zoomed ? "contract-outline" : "expand-outline"} size={16} color="#fff" />
            <Text style={styles.zoomToggleText}>
              {zoomed ? "Сбросить масштаб" : "Увеличить"}
            </Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "rgba(5, 8, 13, 0.96)",
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  iconBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: "rgba(255,255,255,0.12)",
    alignItems: "center",
    justifyContent: "center",
  },
  fileName: {
    flex: 1,
    color: "#f1f5f9",
    fontSize: 14,
    fontWeight: "600",
  },
  statusBanner: {
    backgroundColor: "rgba(244,63,94,0.25)",
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  statusText: { color: "#fecdd3", fontSize: 12, textAlign: "center" },
  scrollContent: {
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  bottomHint: {
    alignItems: "center",
    paddingVertical: 12,
  },
  zoomToggleBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "rgba(255,255,255,0.14)",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
  },
  zoomToggleText: { color: "#fff", fontSize: 12, fontWeight: "600" },
});
