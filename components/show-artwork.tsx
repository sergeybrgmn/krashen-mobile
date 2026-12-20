import { Image } from 'expo-image';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Colors, Radii } from '@/constants/theme';
import { MEDIA_USER_AGENT } from '@/constants/user-agent';

interface Props {
  uri: string | null | undefined;
  /** Its first letter stands in when there is no artwork or it doesn't load. */
  title: string;
  size: number;
}

/** A show's square artwork, as on Home's podcast cards. */
export function ShowArtwork({ uri, title, size }: Props) {
  // Tracked by URL, so a recycled row doesn't inherit another show's failure.
  const [failedUri, setFailedUri] = useState<string | null>(null);
  const showImage = !!uri && failedUri !== uri;
  const box = { width: size, height: size, borderRadius: size >= 80 ? Radii.md : Radii.sm };

  return (
    <View style={[styles.box, box]}>
      {showImage ? (
        <Image
          source={{ uri, headers: { 'User-Agent': MEDIA_USER_AGENT } }}
          style={styles.image}
          contentFit="cover"
          transition={150}
          onError={() => setFailedUri(uri)}
        />
      ) : (
        <ThemedText style={[styles.initial, { fontSize: Math.round(size * 0.4), lineHeight: size }]}>
          {title.charAt(0)}
        </ThemedText>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    overflow: 'hidden',
    // Lighter than the cards it sits on, so a missing cover still reads as a tile.
    backgroundColor: 'rgba(148, 163, 184, 0.16)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  image: {
    width: '100%',
    height: '100%',
  },
  initial: {
    color: Colors.textMuted,
    textAlign: 'center',
  },
});
