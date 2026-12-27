# Battery room sensor (Feather ESP32-S2)

Adafruit Feather ESP32-S2 + Adafruit STCC4/SHT41 (CO₂, temperature, humidity) + LiPo battery.
Every 2 minutes it wakes, measures, publishes to the dashboard's MQTT broker and sleeps:

```
home/sensors/office/temperature   {"value":20.84,"rssi":-61}
home/sensors/office/humidity      {"value":47.3}
home/sensors/office/co2           {"value":655}
home/sensors/office/battery       {"value":87}
```

## Wiring

- Sensor to Feather: one STEMMA QT cable, either socket on the sensor. No soldering.
- Battery: a 3.7 V LiPo in the Feather's JST socket. **Check the polarity first**: the battery's
  red wire must meet the `+` marked on the board. Batteries from other makers are often wired the
  other way round, and that destroys the board. USB-C charges it.
- To make the battery last: the sensor board's green "on" LED is lit all the time. Cutting the
  "LED" jumper on its back turns it off.

## Building (Arduino IDE)

1. Copy `secrets.example.h` to `secrets.h` (git ignores it) and fill it in. The MQTT login is the
   sensors' user on the Pi: `grep '^MQTT_SENSOR_' /opt/home-dashboard/.env`
2. Board: **Adafruit Feather ESP32-S2** (Boards Manager: "esp32" by Espressif). Library:
   **PubSubClient** (Nick O'Leary).
3. Put the Feather in upload mode: hold **BOOT**, press and release **RESET**, let go of BOOT.
   Choose the port that appears, and upload.
4. Press **RESET**, and open the Serial Monitor (115200 baud) within 3 seconds. The first start
   takes about a minute, then the readings are printed as they're sent.

The USB port disappears whenever the board sleeps. That's normal: repeat step 3 to upload again.

## Settings

At the top of the sketch: `ROOM` (snake_case), `REPORT_EVERY_S`, `TEMP_OFFSET_C`, and
`BATTERY_SIZE_CODE` (only for Feathers with the older LC709203F gauge; the back of the board says
which). The dashboard marks a room sensor as stopped after 5 minutes.

## Getting good CO₂ readings

The STCC4 calibrates itself, assuming the lowest level it meets is fresh air (about 400 ppm).

- **First 12 hours:** it's settling in. CO₂ can be well off until then.
- **After that, and about once a week:** let it meet fresh air, by airing the room well or putting
  it by an open window for a while (not below 10 °C).
- After a reset or flat battery, allow an hour for it to settle again.
- Accuracy is ±(100 ppm + 10 %), so expect it to differ from the kitchen's SenseAir S8.
- It works by heat conduction through air, so other gases can also shift it.

## Behaviour

- The sensor stays powered and keeps measuring (about 1 mA) while the ESP32 sleeps. Its low-power
  single-shot mode isn't used: it read 1,000-1,500 ppm too high here (27 December 2026).
- If Wi-Fi or the Pi is down 5 times running, it tries only every 10 minutes until it's back.
  Readings from an outage aren't kept.
- If the sensor fails 3 times running, it's switched off and on and started again.
