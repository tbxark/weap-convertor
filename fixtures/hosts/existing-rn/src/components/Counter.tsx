import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

export interface CounterProps {
  title: string;
}

/** The host's own counter. Migrated screens reuse it instead of a converted copy. */
export default function Counter({ title }: CounterProps) {
  const [count, setCount] = useState(0);
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
      <Text>
        {title}: {count}
      </Text>
      <Pressable accessibilityRole="button" onPress={() => setCount((n) => n + 1)}>
        <Text>+1</Text>
      </Pressable>
    </View>
  );
}
