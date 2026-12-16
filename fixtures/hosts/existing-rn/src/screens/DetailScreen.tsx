import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { Text, View } from 'react-native';
import type { RootStackParamList } from '../navigation/types';

export default function DetailScreen({
  route,
}: NativeStackScreenProps<RootStackParamList, 'Detail'>) {
  return (
    <View>
      <Text>Item {route.params.id}</Text>
    </View>
  );
}
