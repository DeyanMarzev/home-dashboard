import { createBrowserRouter } from 'react-router';
import { Layout } from './components/Layout.js';
import { EnergyPage } from './pages/Energy.js';
import { HeatingPage } from './pages/Heating.js';
import { OverviewPage } from './pages/Overview.js';
import { RoomsPage } from './pages/Rooms.js';
import { SystemPage } from './pages/System.js';
import { WaterPage } from './pages/Water.js';
import { WeatherPage } from './pages/Weather.js';
import { WifiPage } from './pages/Wifi.js';
import { MiscPage } from './pages/Misc.js';
import { ReportsPage } from './pages/Reports.js';
import { SettingsPage } from './pages/Settings.js';
import { SmartThingsCallbackPage } from './pages/SmartThingsCallback.js';

export const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      { path: '/', element: <OverviewPage /> },
      { path: '/rooms', element: <RoomsPage /> },
      { path: '/weather', element: <WeatherPage /> },
      { path: '/energy', element: <EnergyPage /> },
      { path: '/heating', element: <HeatingPage /> },
      { path: '/water', element: <WaterPage /> },
      { path: '/wifi', element: <WifiPage /> },
      { path: '/misc', element: <MiscPage /> },
      { path: '/system', element: <SystemPage /> },
      { path: '/settings', element: <SettingsPage /> },
      { path: '/reports', element: <ReportsPage /> },
      { path: '/smartthings/callback', element: <SmartThingsCallbackPage /> },
      { path: '*', element: <OverviewPage /> },
    ],
  },
]);
