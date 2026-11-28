#define S1 34
#define S2 35
#define S3 36
#define S4 39
#define S5 13

void setup() {
  Serial.begin(115200);

  pinMode(S1, INPUT);
  pinMode(S2, INPUT);
  pinMode(S3, INPUT);
  pinMode(S4, INPUT);
  pinMode(S5, INPUT);

  Serial.println("5 Channel IR Sensor Test");
}

void loop() {
  Serial.print("S1: "); Serial.print(digitalRead(S1));
  Serial.print(" | S2: "); Serial.print(digitalRead(S2));
  Serial.print(" | S3: "); Serial.print(digitalRead(S3));
  Serial.print(" | S4: "); Serial.print(digitalRead(S4));
  Serial.print(" | S5: "); Serial.println(digitalRead(S5));

  delay(200);
}