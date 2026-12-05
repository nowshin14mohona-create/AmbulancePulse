import 'package:flutter_test/flutter_test.dart';
import 'package:ambulance_pulse/main.dart';

void main() {
  testWidgets('Ambulance Pulse app loads', (WidgetTester tester) async {
    await tester.pumpWidget(const AmbulancePulseApp());

    expect(find.text('Ambulance Pulse'), findsOneWidget);

    await tester.pump(const Duration(seconds: 3));
    await tester.pump();
  });
}
