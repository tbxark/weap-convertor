import { Text, View } from 'react-native';
import Counter from '../components/Counter';

/** Legacy placeholder that the migrated home page replaces. */
export default function HomeScreen() {
  return (
    <View>
      <Text>Home</Text>
      <Counter title="Visits" />
    </View>
  );
}
