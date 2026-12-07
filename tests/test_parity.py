import asyncio
import os
import tempfile
import unittest
from unittest.mock import patch

import aiohttp

from slbot.connectors.platforms import twitch_events
from slbot.connectors.simulator import sample_event
from slbot.connectors.tiktok import normalize_tikfinity
from slbot.core.config import Action, Config
from slbot.core.events import Event
from slbot.runtime import Runtime


class SessionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        data = tempfile.TemporaryDirectory()
        self.addCleanup(data.cleanup)
        env = patch.dict(os.environ, {"SLB_DATA_DIR": data.name})
        env.start()
        self.addCleanup(env.stop)
        self.rt = Runtime(config=Config.defaults(), port=0)
        await self.rt._startup()
        self.addAsyncCleanup(self.rt._shutdown)

    async def test_chat_and_command_not_duplicated(self):
        await self.rt.bus.publish(Event("youtube", "chat", "u", {"text": "<test>"}))
        await self.rt.bus.publish(Event("youtube", "command", "u", {"text": "!test"}))
        await self.rt.bus.publish(sample_event("chat"))
        real, sample = self.rt.chat_snapshot()
        self.assertEqual((real.platform, real.text, real.simulated), ("youtube", "<test>", False))
        self.assertTrue(sample.simulated)

    async def test_history_reports_failure_and_runs_remaining_steps(self):
        action = Action("test", "Mi acción", [{"type": "chat_message"}, {"type": "log", "message": "siguiente"}])
        await self.rt.execute_action(action, sample_event("gift"), "Prueba manual")
        run, = self.rt.action_snapshot()
        self.assertEqual((run.state, run.failures, run.origin), ("Con errores", 1, "Prueba manual"))
        self.assertGreaterEqual(run.duration_ms, 0)
        self.assertIn("siguiente", self.rt.log_history[-1])

    async def test_history_tracks_automatic_runs_and_cancellation(self):
        await self.rt.bus.publish(sample_event("gift"))
        await asyncio.gather(*self.rt._background)
        run, = self.rt.action_snapshot()
        self.assertEqual((run.state, run.platform, run.event), ("Completada", "tiktok", "gift"))
        task = asyncio.create_task(self.rt.execute_action(
            Action("wait", "Espera", [{"type": "wait", "seconds": 30}]), sample_event("gift"), "manual"))
        await asyncio.sleep(0)
        self.assertEqual(self.rt.action_snapshot()[0].state, "En curso")
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual(self.rt.action_snapshot()[-1].state, "Cancelada")

    async def test_goal_updates_and_retains_counts_on_reconnect(self):
        base = f"http://127.0.0.1:{self.rt.port}"
        async with aiohttp.ClientSession() as session:
            async with session.get(base + "/overlay/live-goal/") as page:
                self.assertEqual(page.status, 200)
                self.assertIn("Meta del LIVE", await page.text())
            async with session.ws_connect(base + "/ws/live-goal") as goal:
                await goal.receive_json(timeout=2)
                self.assertEqual((await goal.receive_json(timeout=2))["counts"], {"gift": 0, "follow": 0, "like": 0, "bits": 0})
                await self.rt.bus.publish(sample_event("gift"))
                await self.rt.bus.publish(Event("twitch", "follow", "no aplica"))
                await self.rt.preview_overlay("live-goal")
                self.assertEqual((await goal.receive_json(timeout=2))["channel"], "goal-preview")
                await self.rt.bus.publish(Event("tiktok", "gift", "viewer", {"count": 4}))
                self.assertEqual((await goal.receive_json(timeout=2))["counts"], {"gift": 4, "follow": 0, "like": 0, "bits": 0})
                await self.rt.bus.publish(Event("tiktok", "follow", "viewer"))
                self.assertEqual((await goal.receive_json(timeout=2))["counts"], {"gift": 4, "follow": 1, "like": 0, "bits": 0})
            async with session.ws_connect(base + "/ws/live-goal") as goal:
                await goal.receive_json(timeout=2)
                self.assertEqual((await goal.receive_json(timeout=2))["counts"], {"gift": 4, "follow": 1, "like": 0, "bits": 0})

    async def test_goals_count_confirmed_deltas_and_keep_direct_likes_off_the_bus(self):
        tiktok = self.rt.connectors["tiktok"]
        twitch = self.rt.connectors["twitch"]
        delivered = []
        self.rt.bus.subscribe(delivered.append)
        direct = Event("tiktok", "like", "viewer", {"count": 4, "total": 200})
        await tiktok._publish(direct, 123, metrics_only=True)
        await tiktok._publish(direct, 123, metrics_only=True)
        bridge = normalize_tikfinity({"event": "like", "data": {"likeCount": 6, "totalLikeCount": 206}})
        await tiktok._publish(bridge, "456")
        await tiktok._publish(bridge, "456")
        for index, units in enumerate((0, None, -1, True, 1.5)):
            await tiktok._publish(Event("tiktok", "like", data={"count": units}), index + 200, metrics_only=True)
        await tiktok._publish(Event("tiktok", "like", data={"count": 81, "simulated": True}),
                              300, metrics_only=True)
        cheer = twitch_events("channel.cheer", {"bits": 50})
        await twitch.publish("cheer-1", cheer)
        await twitch.publish("cheer-1", cheer)
        await self.rt.bus.publish(Event("kick", "bits", data={"value": 400}))
        self.assertEqual(delivered[:2], [bridge, cheer[0]])
        self.assertEqual(self.rt.goal_counts, {"gift": 0, "follow": 0, "like": 10, "bits": 50})
        snapshots = self.rt.dashboard.snapshot()
        self.assertEqual(dict(snapshots["tiktok"].totals)["like_units"], 10)
        self.assertEqual(dict(snapshots["twitch"].totals)["bits_value"], 50)
