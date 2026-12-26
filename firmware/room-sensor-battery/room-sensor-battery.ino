// Battery room sensor for the home dashboard: Adafruit Feather ESP32-S2 + Adafruit STCC4/SHT41
// (CO2, temperature, humidity) on the STEMMA QT socket + LiPo battery.
//
// Every 2 minutes: wake, measure, join Wi-Fi, publish to home/sensors/<ROOM>/<metric> on the
// dashboard's MQTT broker (docs/03 § room_sensors), deep sleep. No "ts" is sent: readings are
// seconds old, so the dashboard uses the arrival time and the sensor needs no clock.
//
// The STCC4 calibrates itself from its own history, so it must stay powered while the ESP32
// sleeps (see sensorPowerCycle) and must never be more than 10 minutes between readings.
//
// Setup: copy secrets.example.h to secrets.h and fill it in; see README.md.

#include <WiFi.h>
#include <Wire.h>
#include <PubSubClient.h>
#include <driver/gpio.h>
#include <esp_sleep.h>
#include "secrets.h"

#ifndef ARDUINO_ADAFRUIT_FEATHER_ESP32S2
#error "Choose the board 'Adafruit Feather ESP32-S2' (the pins and battery gauge are specific to it)"
#endif

// ---- Settings for this sensor ---------------------------------------------------------------

// The room, in snake_case: it becomes the name on the dashboard ("office" → Office).
#define ROOM "office"

// The dashboard calls a room sensor stopped after 5 minutes, so 120 s allows one lost report.
const uint32_t REPORT_EVERY_S = 120;

// Added to the temperature, if it reads high or low against another thermometer. Humidity is
// corrected to match (relative humidity depends on temperature).
const float TEMP_OFFSET_C = 0.0;

// Only used by Feathers with the older LC709203F battery gauge: the nearest battery size.
// 100 mAh 0x08 · 200 0x0B · 500 0x10 · 1000 0x19 · 2000 0x2D · 3000 0x36
const uint16_t BATTERY_SIZE_CODE = 0x2D;

// The STCC4 needs up to 12 h of continuous measuring after its first power-up. The ESP32 still
// sleeps between reports meanwhile; the sensor itself draws about 1 mA.
const uint32_t WARM_UP_S = 12UL * 3600;

static_assert(REPORT_EVERY_S >= 5 && REPORT_EVERY_S <= 600, "the STCC4 needs a reading every 5 to 600 s");

// ---- State ----------------------------------------------------------------------------------

// Survives deep sleep, not a reset or power loss.
RTC_DATA_ATTR struct {
  bool sensorReady;      // powered, checked and measuring
  bool continuous;       // still in the 12 h warm-up
  uint32_t warmUpWakes;  // reports made during the warm-up
  uint8_t sensorFails;   // in a row
  uint8_t networkFails;  // in a row
  uint32_t wakes;
  bool haveAccessPoint;  // last access point, to skip the Wi-Fi scan
  uint8_t bssid[6];
  int32_t channel;
} rtc;

struct Readings {
  bool ok = false;
  int co2 = 0;
  float temperature = 0, humidity = 0;
  float battery = NAN;  // %, NAN if there's no gauge
} latest;

WiFiClient net;
PubSubClient mqtt(net);

// ---- STCC4 (Sensirion datasheet, June 2025, § 3.4) --------------------------------------------
// Spoken to directly: the Adafruit library's begin() resets the sensor, which must not happen
// on every wake.

const uint8_t STCC4_ADDRESS = 0x64;
const uint16_t CMD_START_CONTINUOUS = 0x218B;
const uint16_t CMD_STOP_CONTINUOUS = 0x3F86;
const uint16_t CMD_READ_MEASUREMENT = 0xEC05;
const uint16_t CMD_SINGLE_SHOT = 0x219D;
const uint16_t CMD_SLEEP = 0x3650;
const uint16_t CMD_CONDITION = 0x29BC;
const uint16_t CMD_PRODUCT_ID = 0x365B;
const uint32_t STCC4_PRODUCT_ID = 0x0901018A;
const uint16_t STATUS_VOLTAGE_ERROR = 0x0001;
const uint16_t STATUS_NO_SHT = 0x0010;

uint8_t sensirionCrc(const uint8_t *data) {
  uint8_t crc = 0xFF;
  for (int i = 0; i < 2; i++) {
    crc ^= data[i];
    for (int bit = 0; bit < 8; bit++) crc = (crc & 0x80) ? (crc << 1) ^ 0x31 : crc << 1;
  }
  return crc;
}

bool stcc4Command(uint16_t command) {
  Wire.beginTransmission(STCC4_ADDRESS);
  Wire.write(command >> 8);
  Wire.write(command & 0xFF);
  return Wire.endTransmission() == 0;
}

/** Sends a command, then reads `count` 16-bit words, checking each one's CRC. */
bool stcc4Read(uint16_t command, uint16_t *words, int count) {
  if (!stcc4Command(command)) return false;
  delay(2);
  if (Wire.requestFrom(STCC4_ADDRESS, (uint8_t)(count * 3)) != count * 3) return false;
  for (int i = 0; i < count; i++) {
    uint8_t b[3];
    for (uint8_t &x : b) x = Wire.read();
    if (sensirionCrc(b) != b[2]) return false;
    words[i] = (b[0] << 8) | b[1];
  }
  return true;
}

void stcc4Wake() {
  Wire.beginTransmission(STCC4_ADDRESS);
  Wire.write((uint8_t)0x00);  // never acknowledged, so the result means nothing
  Wire.endTransmission();
  delay(6);
}

/** Saturation vapour pressure (hPa), Magnus formula. */
float saturation(float c) { return 6.112f * expf(17.62f * c / (243.12f + c)); }

bool stcc4Measurement() {
  uint16_t w[4];
  bool got = false;
  for (int attempt = 0; attempt < 10 && !got; attempt++) {  // it refuses while no data is ready
    if (attempt > 0) delay(150);
    got = stcc4Read(CMD_READ_MEASUREMENT, w, 4);
  }
  if (!got) {
    Serial.println("STCC4: no measurement");
    return false;
  }
  if (w[3] & (STATUS_NO_SHT | STATUS_VOLTAGE_ERROR)) {
    Serial.printf("STCC4: status 0x%04X (0x0010 = SHT41 not answering, 0x0001 = supply voltage)\n", w[3]);
    return false;
  }
  float rawC = w[1] * 175.0f / 65535.0f - 45.0f;
  float rh = w[2] * 125.0f / 65535.0f - 6.0f;
  latest.co2 = w[0];
  latest.temperature = rawC + TEMP_OFFSET_C;
  latest.humidity = constrain(rh * saturation(rawC) / saturation(latest.temperature), 0.0f, 100.0f);
  latest.ok = true;
  return true;
}

/**
 * Switches the STEMMA QT socket's power off and on, then latches it on through deep sleep.
 * The pin's "on" level depends on the Feather's revision: it is the opposite of its resting
 * level. The latch is deliberately never released on a timer wake: the core's initVariant()
 * would misread the latched pin and switch the sensor off.
 */
void sensorPowerCycle() {
  const gpio_num_t pin = (gpio_num_t)PIN_I2C_POWER;
  gpio_hold_dis(pin);
  pinMode(PIN_I2C_POWER, INPUT);
  delay(200);  // off long enough for the sensor to lose power
  bool resting = digitalRead(PIN_I2C_POWER);
  pinMode(PIN_I2C_POWER, OUTPUT);
  digitalWrite(PIN_I2C_POWER, !resting);
  gpio_hold_en(pin);
  delay(50);
}

/** After a reset or battery change (about 50 s): check the sensor and start its warm-up. */
bool sensorStart() {
  uint16_t id[2] = {0, 0};
  bool found = stcc4Read(CMD_PRODUCT_ID, id, 2);
  uint32_t product = ((uint32_t)id[0] << 16) | id[1];
  if (!found || product != STCC4_PRODUCT_ID) {
    Serial.printf("STCC4 not found at 0x64 (id 0x%08lX): check the STEMMA QT cable\n", (unsigned long)product);
    return false;
  }
  Serial.println("STCC4 found. Conditioning it (22 s)...");
  if (!stcc4Command(CMD_CONDITION)) return false;
  delay(22500);
  if (!stcc4Command(CMD_START_CONTINUOUS)) return false;
  Serial.println("Measuring. The first 20 s are a fixed 390 ppm, so waiting for them to pass...");
  delay(25000);
  rtc.continuous = true;
  rtc.warmUpWakes = 0;
  rtc.sensorReady = true;
  return true;
}

void measure() {
  if (!rtc.sensorReady) {
    sensorPowerCycle();
    Wire.begin();
    if (!sensorStart()) return;
  } else {
    Wire.begin();
  }

  bool ok;
  if (rtc.continuous) {
    ok = stcc4Measurement();
    if (++rtc.warmUpWakes >= WARM_UP_S / REPORT_EVERY_S && stcc4Command(CMD_STOP_CONTINUOUS)) {
      delay(1250);
      stcc4Command(CMD_SLEEP);
      delay(2);
      rtc.continuous = false;
    }
  } else {
    stcc4Wake();
    ok = stcc4Command(CMD_SINGLE_SHOT);
    if (ok) {
      delay(510);
      ok = stcc4Measurement();
    }
    stcc4Command(CMD_SLEEP);
    delay(2);
  }

  if (ok) rtc.sensorFails = 0;
  else if (++rtc.sensorFails >= 3) {  // power-cycle it and start again at the next wake
    rtc.sensorFails = 0;
    rtc.sensorReady = false;
  }
}

// ---- Battery gauge ----------------------------------------------------------------------------
// Newer Feathers have a MAX17048 (0x36), older ones an LC709203F (0x0B). Neither is reset on
// waking: they learn the battery's state over time.

const uint8_t MAX17048_ADDRESS = 0x36;
const uint8_t LC709203F_ADDRESS = 0x0B;

bool answers(uint8_t address) {
  Wire.beginTransmission(address);
  return Wire.endTransmission() == 0;
}

uint8_t smbusCrc(const uint8_t *data, int len) {
  uint8_t crc = 0;
  while (len--) {
    crc ^= *data++;
    for (int bit = 0; bit < 8; bit++) crc = (crc & 0x80) ? (crc << 1) ^ 0x07 : crc << 1;
  }
  return crc;
}

void lcWrite(uint8_t reg, uint16_t value) {
  uint8_t b[5] = {LC709203F_ADDRESS << 1, reg, (uint8_t)(value & 0xFF), (uint8_t)(value >> 8), 0};
  b[4] = smbusCrc(b, 4);
  Wire.beginTransmission(LC709203F_ADDRESS);
  Wire.write(b + 1, 4);
  Wire.endTransmission();
}

void readBattery(bool freshStart) {
  float percent = NAN;
  if (answers(MAX17048_ADDRESS)) {
    Wire.beginTransmission(MAX17048_ADDRESS);
    Wire.write((uint8_t)0x04);  // state of charge, 1/256 %
    if (Wire.endTransmission(false) == 0 && Wire.requestFrom(MAX17048_ADDRESS, (uint8_t)2) == 2) {
      uint8_t high = Wire.read();
      percent = high + Wire.read() / 256.0f;
    }
  } else if (answers(LC709203F_ADDRESS)) {
    if (freshStart) {
      lcWrite(0x15, 0x0001);             // operational mode
      lcWrite(0x0B, BATTERY_SIZE_CODE);  // battery size
      lcWrite(0x12, 0x0001);             // 4.2 V battery
      delay(100);
    }
    uint8_t b[6] = {LC709203F_ADDRESS << 1, 0x0F, (LC709203F_ADDRESS << 1) | 1};
    Wire.beginTransmission(LC709203F_ADDRESS);
    Wire.write(b[1]);  // charge left, 0.1 %
    if (Wire.endTransmission(false) == 0 && Wire.requestFrom(LC709203F_ADDRESS, (uint8_t)3) == 3) {
      for (int i = 3; i < 6; i++) b[i] = Wire.read();
      if (smbusCrc(b, 5) == b[5]) percent = ((b[4] << 8) | b[3]) / 10.0f;
    }
  }
  if (!isnan(percent)) latest.battery = constrain(percent, 0.0f, 100.0f);
}

// ---- Wi-Fi and MQTT ---------------------------------------------------------------------------

volatile uint8_t wifiFailReason = 0;  // ESP-IDF wifi_err_reason_t of the last failed attempt

void onWifiDisconnected(WiFiEvent_t, WiFiEventInfo_t info) {
  wifiFailReason = info.wifi_sta_disconnected.reason;
}

bool waitForWifi(uint32_t timeoutMs) {
  uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < timeoutMs) delay(10);
  return WiFi.status() == WL_CONNECTED;
}

bool joinWifi() {
  WiFi.onEvent(onWifiDisconnected, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  bool up = false;
  if (rtc.haveAccessPoint) {  // straight to the last access point: no scan, much less battery
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD, rtc.channel, rtc.bssid);
    up = waitForWifi(3500);  // normally 1.6 s, nearly all of it the router giving out an address
    if (!up) {
      Serial.printf("Quick Wi-Fi reconnect failed (reason %d), scanning\n", (int)wifiFailReason);
      WiFi.disconnect();
    }
  }
  if (!up) {
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    up = waitForWifi(12000);
  }
  rtc.haveAccessPoint = up;
  if (!up) {
    Serial.printf("Wi-Fi \"%s\" not joined (reason %d): check secrets.h; it must be 2.4 GHz\n", WIFI_SSID, (int)wifiFailReason);
    return false;
  }
  memcpy(rtc.bssid, WiFi.BSSID(), 6);
  rtc.channel = WiFi.channel();
  return true;
}

bool publish(const char *metric, float value, int decimals, bool withRssi = false) {
  char topic[64], payload[64];
  snprintf(topic, sizeof(topic), "home/sensors/%s/%s", ROOM, metric);
  int n = snprintf(payload, sizeof(payload), "{\"value\":%.*f", decimals, value);
  if (withRssi) n += snprintf(payload + n, sizeof(payload) - n, ",\"rssi\":%d", (int)WiFi.RSSI());
  snprintf(payload + n, sizeof(payload) - n, "}");
  bool sent = mqtt.publish(topic, payload);
  Serial.printf("%s %s%s\n", topic, payload, sent ? "" : "  NOT SENT");
  return sent;
}

/** Several short tries: a lost first packet would otherwise cost 3 s of radio time. */
bool joinMqtt() {
  net.setConnectionTimeout(700);
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setSocketTimeout(3);
  for (int attempt = 0; attempt < 5; attempt++) {
    if (mqtt.connect("home-sensor-" ROOM, MQTT_USER, MQTT_PASSWORD)) return true;
    if (mqtt.state() > 0) break;  // the broker answered and refused: trying again won't help
    delay(50);
  }
  Serial.printf("MQTT failed (state %d; 4 or 5 = wrong login, -2 = can't reach %s)\n", mqtt.state(), MQTT_HOST);
  return false;
}

bool report() {
  uint32_t start = millis();
  if (!joinWifi()) return false;
  uint32_t joined = millis();
  if (!joinMqtt()) return false;
  Serial.printf("Wi-Fi took %lu ms, MQTT %lu ms\n", (unsigned long)(joined - start), (unsigned long)(millis() - joined));
  bool sent = true;
  if (latest.ok) {
    sent &= publish("temperature", latest.temperature, 2, true);
    sent &= publish("humidity", latest.humidity, 1);
    sent &= publish("co2", latest.co2, 0);
  }
  if (!isnan(latest.battery)) sent &= publish("battery", latest.battery, 0);
  mqtt.disconnect();
  delay(100);  // let the last packets leave before the radio goes off
  return sent;
}

// ---- One wake, start to finish ------------------------------------------------------------------

void setup() {
  bool freshStart = esp_sleep_get_wakeup_cause() != ESP_SLEEP_WAKEUP_TIMER;
  digitalWrite(NEOPIXEL_POWER, LOW);  // the core switches the colour LED on at every boot
  Serial.begin(115200);
  if (freshStart) {
    memset(&rtc, 0, sizeof(rtc));
    delay(3000);  // time for the Serial Monitor to attach
    Serial.println("\nBattery room sensor \"" ROOM "\" starting");
  }

  measure();  // before Wi-Fi: its current bursts disturb the sensor's supply
  readBattery(freshStart);

  // With the network down, try only every fifth wake so the battery lasts. The sensor is still
  // read each time: its self-calibration needs that.
  bool tryNetwork = rtc.networkFails < 5 || rtc.wakes % 5 == 0;
  if (tryNetwork && (latest.ok || !isnan(latest.battery))) {
    if (report()) rtc.networkFails = 0;
    else if (rtc.networkFails < 255) rtc.networkFails++;
  }
  rtc.wakes++;

  WiFi.disconnect(true);
  Serial.printf("Awake %lu ms, sleeping\n", (unsigned long)millis());
  Serial.flush();
  uint32_t awakeMs = freshStart ? 0 : millis();
  uint32_t periodMs = REPORT_EVERY_S * 1000;
  uint32_t sleepMs = awakeMs + 5000 < periodMs ? periodMs - awakeMs : 5000;
  esp_deep_sleep((uint64_t)sleepMs * 1000);
}

void loop() {}
