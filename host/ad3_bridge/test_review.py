"""Retrospective review: recorded files stay untouched, labels are append-only and sample-exact."""
from contextlib import contextmanager
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import hashlib
import json
from pathlib import Path
import shutil
import sys
import threading
import unittest
import uuid

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
from manager import BridgeManager
from review import FS, REVIEW_FILE, STATUS_FILE, TRASH_FILE, ReviewStore
from server import handler_for

RUN = 'ad3-' + 'e' * 32


@contextmanager
def recorded_run(seconds=3.0):
    root = ROOT / 'captures/test_tmp'
    root.mkdir(parents=True, exist_ok=True)
    output = root / ('ad3-review-test-' + uuid.uuid4().hex)
    run = output / RUN
    run.mkdir(parents=True)
    try:
        n = int(seconds * FS)
        t = np.arange(n) / FS
        data = np.stack([1e-4 * np.sin(2 * np.pi * 700 * t), 1e-3 * np.sin(2 * np.pi * 10 * t)], axis=1)
        data.astype('<f8').tofile(run / 'samples.f64')
        (run / 'manifest.json').write_text(json.dumps(dict(
            origin='LIVE', run_id='e' * 32, started_at_pc='2026-11-13T00:00:00+00:00', complete=True,
            request=dict(note='test run'))), encoding='utf-8')
        rows = ['t_center_s,rms_V,smoothed_V,baseline_V,score,state,reason,ch1_rms_V']
        for i in range(int(seconds / .02) - 10):
            rows.append(f'{.11 + i * .02:.2f},3e-5,3e-5,,{"" if i < 5 else 1.5},ARMED,,6e-5')
        (run / 'features.csv').write_text('\n'.join(rows) + '\n', encoding='utf-8')
        (run / 'candidates.jsonl').write_text(json.dumps(dict(t_start_s=1.0, t_end_s=1.4, peak_score=9.0)) + '\n',
                                               encoding='utf-8')
        (run / 'annotations.jsonl').write_text(json.dumps(dict(kind='NOISE', t_s=2.0)) + '\n', encoding='utf-8')
        yield output
    finally:
        output.resolve().relative_to(root.resolve())
        shutil.rmtree(output)


def digests(run):
    return {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in run.iterdir()
            if p.name not in (REVIEW_FILE, STATUS_FILE, TRASH_FILE)}


class ReviewTest(unittest.TestCase):
    def test_overview_wave_and_labels_leave_recorded_files_untouched(self):
        with recorded_run() as output:
            run = output / RUN
            before = digests(run)
            store = ReviewStore(output)
            runs = store.runs()
            self.assertEqual([r['run'] for r in runs], [RUN])
            self.assertEqual(runs[0]['duration_s'], 3.0)
            ov = store.overview(RUN)
            self.assertEqual(ov['biological_activity'], 'UNKNOWN')
            self.assertEqual(ov['low_activity']['schema'], 'bll.lowfreq_activity.v1')
            self.assertEqual(ov['forest_activity']['biological_activity'], 'UNKNOWN')  # forest strip (reference)
            self.assertIsInstance(ov['forest_activity']['activity_like_spans'], list)
            self.assertIsNone(ov['xiao_forest_activity'])               # no XIAO forest file in this run
            sh = ov['shadow_triggers']                                  # shadow period (reference only)
            self.assertEqual(sh['b2']['count'], len(ov['candidates']))
            self.assertEqual(sh['sources']['FOREST_XIAO'], dict(status='UNAVAILABLE'))
            self.assertEqual(sh['sources']['LOWFREQ_RATIO_3']['count'], len(ov['low_activity']['activity_like_spans']))
            self.assertNotIn('_lowfreq', ov)                    # numpy rows stay server-side
            self.assertEqual(len(ov['lowfreq']['t']), len(ov['lowfreq']['ch2']))  # 1-40 Hz RMS for the demo graph
            json.dumps(ov)
            self.assertEqual(len(ov['candidates']), 1)
            self.assertEqual(ov['live_marks'][0]['kind'], 'NOISE')
            self.assertIsNone(ov['band']['score'][0])  # warm-up has no score: missing, not zero
            self.assertGreater(max(v for v in ov['low']['ch2'][len(ov['low']['ch2']) // 4:] if v), .5)  # 10 Hz, 1 mV
            wave = store.wave(RUN, 1.0, 1.5)
            self.assertAlmostEqual(wave['t0'], 1.0)
            self.assertLessEqual(len(wave['t']), 2000)
            self.assertAlmostEqual(max(wave['ch1_max']), .1, places=2)  # mV
            first = store.annotate(RUN, dict(kind='LARVA_START', t_s=1.234567, note='動画で確認'))['record']
            self.assertEqual(first['sample'], 123457)
            self.assertEqual(first['source'], 'HUMAN_REVIEW')
            second = store.annotate(RUN, dict(kind='LARVA_END', t_s=2.5))['record']
            result = store.annotate(RUN, dict(kind='RETRACT', target_seq=first['seq']))
            self.assertEqual([m['seq'] for m in result['review_marks']], [second['seq']])
            lines = (run / REVIEW_FILE).read_text(encoding='utf-8').splitlines()
            self.assertEqual(len(lines), 3)  # retraction is appended, history kept
            self.assertEqual(digests(run), before)
            self.assertEqual(store.runs()[0]['review_marks'], 1)
            # blind labelling: kept on time labels only, never a string; plain labels carry no flag
            self.assertNotIn('blind', second)
            blind = store.annotate(RUN, dict(kind='NOISE', t_s=2.0, blind=True))['record']
            self.assertIs(blind['blind'], True)
            with self.assertRaises(ValueError):
                store.annotate(RUN, dict(kind='NOISE', t_s=2.1, blind='yes'))
            undo = store.annotate(RUN, dict(kind='RETRACT', target_seq=blind['seq'], blind=True))['record']
            self.assertNotIn('blind', undo)
            self.assertEqual(digests(run), before)

    def test_overview_shows_what_the_xiao_forest_answered(self):
        with recorded_run() as output:
            recs = [dict(kind='BEGIN', core='lowfreq-forest-core-v1', threshold=.5781),
                    dict(kind='WINDOW', t_ms=10125, p=.7, active=True, arm=False),
                    dict(kind='WINDOW', t_ms=10375, p=None, active=False, arm=True),
                    dict(kind='SPAN', t0_s=10.0, t1_s=10.25, peak_p=.7, windows=1), dict(kind='END')]
            (output / RUN / 'xiao_lowfreq.jsonl').write_text(''.join(json.dumps(r) + chr(10) for r in recs), encoding='utf-8')
            x = ReviewStore(output).overview(RUN)['xiao_forest_activity']
            self.assertEqual((x['status'], x['windows'], x['arm_windows']), ('ENDED', 2, 1))
            self.assertEqual(x['activity_like_spans'], [dict(t0_s=10.0, t1_s=10.25, peak_p=.7)])
            [trig] = ReviewStore(output).overview(RUN)['shadow_triggers']['sources']['FOREST_XIAO']['triggers']
            self.assertEqual(trig['t_s'], 10.25)  # known at the end of the span's first window
            self.assertEqual(x['biological_activity'], 'UNKNOWN')

    def test_annotation_status_starts_untouched_and_done_is_explicit(self):
        from review import STATUS_FILE
        with recorded_run() as output:
            run = output / RUN
            before = digests(run)
            store = ReviewStore(output)
            status = lambda: store.runs()[0]['review_status']
            self.assertEqual(status(), 'NOT_STARTED')
            self.assertEqual(store.overview(RUN)['review_status']['status'], 'NOT_STARTED')
            with self.assertRaises(ValueError):  # only a person reopens a DONE run
                store.set_review_status(RUN, dict(status='IN_PROGRESS'))
            first = store.annotate(RUN, dict(kind='NOISE', t_s=1.0))
            self.assertEqual(first['review_status']['status'], 'IN_PROGRESS')
            store.annotate(RUN, dict(kind='RETRACT', target_seq=first['record']['seq']))
            self.assertEqual(status(), 'IN_PROGRESS')  # removing every label is still work done
            done = store.set_review_status(RUN, dict(status='DONE'))
            self.assertEqual(done['review_status']['status'], 'DONE')
            self.assertTrue(done['review_status']['done_at_pc'])
            with self.assertRaises(ValueError):
                store.set_review_status(RUN, dict(status='DONE'))
            store.annotate(RUN, dict(kind='NOISE', t_s=2.0))
            self.assertEqual(status(), 'DONE')  # stays done until reopened
            store.set_review_status(RUN, dict(status='IN_PROGRESS'))
            self.assertEqual(status(), 'IN_PROGRESS')
            for bad in ('NOT_STARTED', 'done', None):
                with self.assertRaises(ValueError):
                    store.set_review_status(RUN, dict(status=bad))
            self.assertEqual(len((run / STATUS_FILE).read_text(encoding='utf-8').splitlines()), 2)
            self.assertEqual(digests(run), before)  # recorded files are never touched

    def test_deleted_run_goes_to_the_trash_and_comes_back_unchanged(self):
        from review import TRASH_FILE
        with recorded_run() as output:
            run = output / RUN
            before = digests(run)
            store = ReviewStore(output)
            store.annotate(RUN, dict(kind='NOISE', t_s=1.0))
            record = store.set_trashed(RUN, True, dict(reason=' 動作テスト '))
            self.assertEqual((record['deleted'], record['reason']), (True, '動作テスト'))
            self.assertEqual(store.runs(), [])
            self.assertEqual(store.diary()['entries'], [])
            for call in (lambda: store.overview(RUN), lambda: store.episodes(RUN),
                         lambda: store.annotate(RUN, dict(kind='NOISE', t_s=1.0)),
                         lambda: store.set_trashed(RUN, True, {})):
                with self.assertRaises(ValueError):
                    call()
            [row] = store.trash()
            self.assertEqual((row['run'], row['reason'], row['duration_s']), (RUN, '動作テスト', 3.0))
            store.set_trashed(RUN, False, {})
            self.assertEqual([r['run'] for r in store.runs()], [RUN])
            self.assertEqual(store.runs()[0]['review_marks'], 1)  # labels come back as they were
            self.assertEqual(store.trash(), [])
            with self.assertRaises(ValueError):
                store.set_trashed(RUN, False, {})
            self.assertEqual(len((run / TRASH_FILE).read_text(encoding='utf-8').splitlines()), 2)
            after = {k: v for k, v in digests(run).items() if k != TRASH_FILE}
            self.assertEqual(after, before)  # recorded files are never touched
            with self.assertRaises(ValueError):
                store.set_trashed('ad3-' + '0' * 32, True, {})
            with self.assertRaises(ValueError):
                store.set_trashed(RUN, True, dict(reason='x' * 301))
            busy = ReviewStore(output, busy_run=lambda: RUN)
            with self.assertRaises(BlockingIOError):
                busy.set_trashed(RUN, True, {})

    def test_moving_a_label_supersedes_it_and_keeps_history(self):
        with recorded_run() as output:
            store = ReviewStore(output)
            start = store.annotate(RUN, dict(kind='DIG_START', t_s=1.0, note='棒'))['record']
            end = store.annotate(RUN, dict(kind='DIG_END', t_s=2.0))['record']
            moved = store.annotate(RUN, dict(kind='DIG_START', t_s=0.8, note='棒', replaces_seq=start['seq']))
            self.assertEqual(moved['record']['moved_from_t_s'], 1.0)
            self.assertEqual(sorted(m['t_s'] for m in moved['review_marks']), [0.8, 2.0])
            again = store.annotate(RUN, dict(kind='DIG_START', t_s=0.7, replaces_seq=moved['record']['seq']))
            self.assertEqual(sorted(m['t_s'] for m in again['review_marks']), [0.7, 2.0])  # chain stays hidden
            for bad in (dict(kind='DIG_END', t_s=1.5, replaces_seq=start['seq']),      # already replaced
                        dict(kind='LARVA_END', t_s=1.5, replaces_seq=end['seq']),      # other kind
                        dict(kind='DIG_END', t_s=1.5, replaces_seq='2')):
                with self.assertRaises(ValueError):
                    store.annotate(RUN, bad)
            # Retracting the latest move brings the previous position back.
            undone = store.annotate(RUN, dict(kind='RETRACT', target_seq=again['record']['seq']))
            self.assertEqual(sorted(m['t_s'] for m in undone['review_marks']), [0.8, 2.0])
            self.assertEqual(len((output / RUN / REVIEW_FILE).read_text(encoding='utf-8').splitlines()), 5)
            # A lasting disturbance is a range; a point disturbance can be moved like any label.
            noise = store.annotate(RUN, dict(kind='NOISE_START', t_s=1.2))['record']
            store.annotate(RUN, dict(kind='NOISE_END', t_s=1.6))
            point = store.annotate(RUN, dict(kind='NOISE', t_s=1.4))['record']
            moved_point = store.annotate(RUN, dict(kind='NOISE', t_s=1.45, replaces_seq=point['seq']))
            kinds = sorted((m['kind'], m['t_s']) for m in moved_point['review_marks'] if m['kind'].startswith('NOISE'))
            self.assertEqual(kinds, [('NOISE', 1.45), ('NOISE_END', 1.6), ('NOISE_START', 1.2)])
            self.assertEqual(noise['kind'], 'NOISE_START')

    def test_editing_a_note_supersedes_the_label_in_place(self):
        with recorded_run() as output:
            store = ReviewStore(output)
            start = store.annotate(RUN, dict(kind='NOISE_START', t_s=1.0))['record']
            store.annotate(RUN, dict(kind='NOISE_END', t_s=2.0))
            edited = store.annotate(RUN, dict(kind='NOISE_START', t_s=start['t_s'], note='アーム戻り',
                                              replaces_seq=start['seq']))
            record = edited['record']
            self.assertEqual((record['note'], record['note_changed_from'], record['sample']), ('アーム戻り', '', start['sample']))
            self.assertNotIn('moved_from_t_s', record)  # same time: not a move
            self.assertEqual(sorted((m['kind'], m['note']) for m in edited['review_marks']),
                             [('NOISE_END', ''), ('NOISE_START', 'アーム戻り')])
            # A move keeps the note and records no note change.
            moved = store.annotate(RUN, dict(kind='NOISE_START', t_s=0.5, note='アーム戻り', replaces_seq=record['seq']))['record']
            self.assertEqual(moved['moved_from_t_s'], 1.0)
            self.assertNotIn('note_changed_from', moved)
            # Retracting the edits brings the old note back; history stays in the file.
            store.annotate(RUN, dict(kind='RETRACT', target_seq=moved['seq']))
            back = store.annotate(RUN, dict(kind='RETRACT', target_seq=record['seq']))
            self.assertEqual([m['note'] for m in back['review_marks'] if m['kind'] == 'NOISE_START'], [''])
            self.assertEqual(len((output / RUN / REVIEW_FILE).read_text(encoding='utf-8').splitlines()), 6)
            with self.assertRaises(ValueError):
                store.annotate(RUN, dict(kind='NOISE_START', t_s=1.0, note='x' * 301, replaces_seq=start['seq']))

    def test_deleting_from_the_graph_removes_both_ends_and_move_history(self):
        with recorded_run() as output:
            store = ReviewStore(output)
            start = store.annotate(RUN, dict(kind='DIG_START', t_s=1.0))['record']
            end = store.annotate(RUN, dict(kind='DIG_END', t_s=2.0))['record']
            moved = store.annotate(RUN, dict(kind='DIG_START', t_s=0.8, replaces_seq=start['seq']))['record']
            point = store.annotate(RUN, dict(kind='NOISE', t_s=1.5))['record']
            for bad in (dict(target_seqs=[]), dict(target_seqs=[moved['seq'], moved['seq']]),
                        dict(target_seqs=[start['seq']]),                       # hidden by the move
                        dict(target_seqs=[moved['seq'], end['seq'], point['seq']]), dict(target_seqs='1')):
                with self.assertRaises(ValueError):
                    store.annotate(RUN, dict(kind='RETRACT', with_history=True, **bad))
            gone = store.annotate(RUN, dict(kind='RETRACT', target_seqs=[moved['seq'], end['seq']], with_history=True))
            # The whole range is gone in one record; the position it was moved from does not come back.
            self.assertEqual([(m['kind'], m['t_s']) for m in gone['review_marks']], [('NOISE', 1.5)])
            self.assertEqual(gone['record']['target_seqs'], [moved['seq'], end['seq']])
            lines = (output / RUN / REVIEW_FILE).read_text(encoding='utf-8').splitlines()
            self.assertEqual(len(lines), 5)  # nothing removed from the file
            # Undo in the page re-adds the labels as new records at the same times.
            store.annotate(RUN, dict(kind='DIG_START', t_s=0.8))
            back = store.annotate(RUN, dict(kind='DIG_END', t_s=2.0))
            self.assertEqual(sorted(m['t_s'] for m in back['review_marks']), [0.8, 1.5, 2.0])

    def test_invalid_requests_and_running_run_are_refused(self):
        with recorded_run() as output:
            store = ReviewStore(output)
            for bad in (dict(kind='LARVA', t_s=1), dict(kind='NOISE', t_s=99), dict(kind='NOISE', t_s=float('nan')),
                        dict(kind='NOISE', t_s='1'), dict(kind='NOISE', t_s=1, note='x' * 301),
                        dict(kind='RETRACT', target_seq=7)):
                with self.assertRaises(ValueError):
                    store.annotate(RUN, bad)
            for run in ('../x', 'ad3-' + 'f' * 32, None):
                with self.assertRaises(ValueError):
                    store.overview(run)
            with self.assertRaises(ValueError):
                store.wave(RUN, 0, 61)
            self.assertFalse((output / RUN / REVIEW_FILE).exists())
            busy = ReviewStore(output, busy_run=lambda: RUN)
            self.assertEqual(busy.runs(), [])
            with self.assertRaises(BlockingIOError):
                busy.annotate(RUN, dict(kind='NOISE', t_s=1))

    def test_http_routes_need_token_for_labels(self):
        with recorded_run() as output:
            manager = BridgeManager(output)
            server = ThreadingHTTPServer(('127.0.0.1', 0), handler_for(manager, 'test-token'))
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                port = server.server_port

                def call(method, path, body=None, token='test-token'):
                    conn = HTTPConnection('127.0.0.1', port, timeout=10)
                    headers = {'Host': f'127.0.0.1:{port}', 'Content-Type': 'application/json'}
                    if token:
                        headers['X-BLL-Token'] = token
                    conn.request(method, path, json.dumps(body) if body is not None else None, headers)
                    response = conn.getresponse()
                    data = response.read()
                    conn.close()
                    return response.status, data

                status, page = call('GET', '/review')
                self.assertEqual(status, 200)
                self.assertIn(b'test-token', page)
                status, data = call('GET', '/api/review/runs')
                self.assertEqual(json.loads(data)['runs'][0]['run'], RUN)
                self.assertEqual(call('GET', f'/api/review/overview?run={RUN}')[0], 200)
                self.assertEqual(call('GET', f'/api/review/wave?run={RUN}&t0=0&t1=x')[0], 400)
                body = dict(run=RUN, kind='SYNC_TAP', t_s=0.5)
                self.assertEqual(call('POST', '/api/review/annotate', body, token=None)[0], 403)
                self.assertEqual(call('POST', '/api/review/annotate', body)[0], 200)
                self.assertEqual(call('GET', f'/files/{RUN}/{REVIEW_FILE}')[0], 200)
            finally:
                server.shutdown()
                server.server_close()


class VideoReviewTest(unittest.TestCase):
    def test_frames_offsets_and_audio_requirement(self):
        import cv2
        with recorded_run() as output:
            run = output / RUN
            writer = cv2.VideoWriter(str(run / 'video.mp4'), cv2.VideoWriter_fourcc(*'mp4v'), 10, (160, 90))
            for i in range(30):  # 3 s, brightness encodes the frame index
                writer.write(np.full((90, 160, 3), i * 8, np.uint8))
            writer.release()
            manifest = json.loads((run / 'manifest.json').read_text(encoding='utf-8'))
            manifest['video'] = dict(status='RECORDED', video_file='video.mp4', recording_s_at_first_block=0.75,
                                     first_block_samples=5000)
            (run / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
            store = ReviewStore(output)
            info = store.overview(RUN)['video']
            self.assertTrue(info['available'])
            self.assertEqual(info['frames'], 30)
            self.assertAlmostEqual(info['offset_s'], 0.7)  # 0.75 s minus the 50 ms first block
            self.assertEqual(info['offset_source'], 'ESTIMATED_PC_RECEIPT')
            self.assertTrue(store.runs()[0]['video'])
            jpeg = store.frame(RUN, 2.0, width=160)
            image = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_GRAYSCALE)
            self.assertAlmostEqual(float(image.mean()), 20 * 8, delta=12)
            with self.assertRaises(LookupError):
                store.frame(RUN, 9.0)
            saved = store.annotate(RUN, dict(kind='VIDEO_OFFSET', offset_s=0.812))
            self.assertEqual(saved['video_offset']['offset_s'], 0.812)
            self.assertEqual(saved['review_marks'], [])  # offsets are not time labels
            ov = store.overview(RUN)
            self.assertEqual(ov['video']['offset_s'], 0.812)
            self.assertEqual(ov['video']['offset_source'], 'SAVED_REVIEW')
            for bad in (float('nan'), 601, '1'):
                with self.assertRaises(ValueError):
                    store.annotate(RUN, dict(kind='VIDEO_OFFSET', offset_s=bad))
            try:
                import av  # noqa: F401
            except ImportError:
                with self.assertRaises(NotImplementedError):
                    store.spectrogram(RUN)
            else:
                with self.assertRaises(LookupError):  # this test video has no audio track
                    store.spectrogram(RUN)
            store.video_cache[1].release()

    def test_black_obs_margins_are_cropped_for_display(self):
        import cv2
        with recorded_run() as output:
            run = output / RUN
            writer = cv2.VideoWriter(str(run / 'video.mp4'), cv2.VideoWriter_fourcc(*'mp4v'), 10, (320, 176))
            for i in range(30):  # camera picture only in the top-left 160x120, like a small OBS source
                image = np.zeros((176, 320, 3), np.uint8)
                image[:120, :160] = 60 + i * 4
                writer.write(image)
            writer.release()
            manifest = json.loads((run / 'manifest.json').read_text(encoding='utf-8'))
            manifest['video'] = dict(status='RECORDED', video_file='video.mp4')
            (run / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
            before = hashlib.sha256((run / 'video.mp4').read_bytes()).hexdigest()
            store = ReviewStore(output)
            image = cv2.imdecode(np.frombuffer(store.frame(RUN, 1.5, width=160), np.uint8), cv2.IMREAD_GRAYSCALE)
            self.assertAlmostEqual(image.shape[0], 120, delta=6)  # margins gone, 4:3 kept
            self.assertGreater(float(image[5:-5, 5:-5].min()), 40)
            self.assertEqual(hashlib.sha256((run / 'video.mp4').read_bytes()).hexdigest(), before)
            store.video_cache[1].release()


class ArmShotTest(unittest.TestCase):
    def test_capture_times_prefer_xiao_then_pc_receipt_then_even_spacing(self):
        from review import arm_shots
        manifest = dict(acquisition=dict(sample_clock_reference=dict(pc_utc_before_ms=1794571200000,
                                                                     pc_utc_after_ms=1794571200000)))
        zero = '2026-11-13T12:00:00'

        def step(n, pose, **extra):
            return dict(action='CAPTURE_' + pose, target_pose=pose, action_id=f'obs-{"a" * 32}-{n}',
                        image_verified=True, image_url=f'/files/x/{n}.jpg',
                        result=dict(capture='SUCCESS', result_event_id=f'xiao/b/{n}'), **extra)
        with recorded_run() as output:
            run = output / RUN
            lines = [dict(candidate_seq=1, status='sending', received_at_pc=zero + '.000+00:00'),
                     dict(candidate_seq=1, status='acknowledged', received_at_pc=zero[:-2] + '30.000+00:00',
                          observation=step(1, 'FRONT'),
                          follow_ups=[step(2, 'TOP', frame_received_at_pc=zero[:-2] + '20.500+00:00'),
                                      step(3, 'BACK'), dict(action='NONE')])]
            (run / 'delivery.jsonl').write_text('\n'.join(json.dumps(x) for x in lines) + '\n', encoding='utf-8')
            shots = arm_shots(run, manifest, {'xiao/b/1': zero[:-2] + '04.250Z'})
            self.assertEqual([(s['pose'], s['t_s'], s['time_basis']) for s in shots],
                             [('FRONT', 4.25, 'XIAO_RESULT_EVENT'), ('TOP', 20.5, 'PC_FRAME_RECEIPT'),
                              ('BACK', 30.0, 'ESTIMATED_EVEN_SPACING')])
            self.assertEqual(arm_shots(run, {}, {}), [])  # no sample clock reference: no times


class ActuationSpanTest(unittest.TestCase):
    def test_arm_spans_from_receipt_lines_or_from_xiao_decision_and_result_times(self):
        from review import actuation_near, actuation_spans
        manifest = dict(acquisition=dict(sample_clock_reference=dict(pc_utc_before_ms=1794571200000,
                                                                     pc_utc_after_ms=1794571200000)))
        at = lambda s: f'2026-11-13T12:00:{s:06.3f}+00:00'
        with recorded_run() as output:
            run = output / RUN
            lines = [dict(kind='MOVE_BEGIN', action_id='a1', pose='TOP', received_at_pc=at(10)),
                     dict(kind='CAPTURE_BEGIN', action_id='a1', pose='TOP', received_at_pc=at(11.5)),
                     dict(kind='PARK_BEGIN', received_at_pc=at(20)),
                     dict(kind='PARK_DONE', elapsed_ms='2100', received_at_pc=at(22.1)),
                     dict(kind='PARK_DONE', elapsed_ms='1500', received_at_pc=at(40), late_read_possible=True)]
            (run / 'actuation.jsonl').write_text('\n'.join(json.dumps(x) for x in lines) + '\n', encoding='utf-8')
            spans = actuation_spans(run, manifest)
            self.assertEqual([(s['kind'], s['t0_s'], s['t1_s']) for s in spans],
                             [('MOVE', 10.0, 11.5), ('PARK', 20.0, 22.1), ('PARK', 38.5, 40.0)])
            self.assertTrue(spans[2]['late_read_possible'])  # begin unseen: the XIAO's own duration
            self.assertEqual(actuation_near(spans, 11.0, 11.2)['relation'], 'DURING')
            self.assertEqual(actuation_near(spans, 23.0, 23.5), dict(relation='AFTER', seconds=0.9, kind='PARK'))
            self.assertIsNone(actuation_near(spans, 30.0, 30.5))
            self.assertEqual(actuation_spans(run, {}), [])
            # Older runs: decision -> result of each capture step from a saved Evidence export.
            (run / 'actuation.jsonl').unlink()
            step = dict(action='CAPTURE_FRONT', target_pose='FRONT', action_id='a2', decision_event_id='x/d/1',
                        result=dict(result_event_id='x/r/2'))
            (run / 'delivery.jsonl').write_text(json.dumps(dict(candidate_seq=1, status='acknowledged',
                                                                observation=step)) + '\n', encoding='utf-8')
            times = {'x/d/1': at(5)[:-6] + 'Z', 'x/r/2': at(8.25)[:-6] + 'Z'}
            spans = actuation_spans(run, manifest, times)
            self.assertEqual([(s['kind'], s['t0_s'], s['t1_s'], s['time_basis']) for s in spans],
                             [('MOVE_AND_CAPTURE', 5.0, 8.25, 'XIAO_DECISION_TO_RESULT')])
            # With the capture duration: the capture is cut off (ramp + settle remain) ...
            spans = actuation_spans(run, manifest, times, {'x/r/2': 1000})
            self.assertEqual([(s['kind'], s['t0_s'], s['t1_s'], s['time_basis']) for s in spans],
                             [('MOVE', 5.0, 7.25, 'XIAO_DECISION_TO_CAPTURE_START')])
            # ... and a settle-only step (arm already at the pose, the XIAO skipped the move) is no arm movement.
            self.assertEqual(actuation_spans(run, manifest, times, {'x/r/2': 2000}), [])
            # A fixed camera has no arm.
            (run / 'delivery.jsonl').write_text(json.dumps(dict(candidate_seq=1, status='acknowledged', observation=dict(
                step, action='CAPTURE_FIXED', target_pose='FIXED'))) + '\n', encoding='utf-8')
            self.assertEqual(actuation_spans(run, manifest, times), [])
            # The review files are never written by this.
            self.assertFalse((run / REVIEW_FILE).exists())

    def test_capture_durations_are_read_from_evidence_exports(self):
        from review import evidence_result_times
        with recorded_run() as output:
            folder = output / 'evidence'
            folder.mkdir()
            base = dict(origin='LIVE', time_quality='ESTIMATED', timestamp_utc='2026-11-13T12:00:05.000Z')
            events = [dict(base, event_id='x/d/1', event_type='POLICY_DECISION'),
                      dict(base, event_id='x/r/2', event_type='OBSERVATION_ACTION_RESULT',
                           result=dict(capture=dict(duration_ms=1410))),
                      dict(base, event_id='x/r/3', event_type='OBSERVATION_ACTION_RESULT',
                           result=dict(capture=dict(duration_ms='1410'))),
                      dict(base, event_id='x/r/4', event_type='OBSERVATION_ACTION_RESULT', origin='SIMULATED',
                           result=dict(capture=dict(duration_ms=900)))]
            (folder / 'evidence-a.jsonl').write_text('\n'.join(json.dumps(e) for e in events) + '\n', encoding='utf-8')
            capture_ms = {}
            times = evidence_result_times([folder], capture_ms)
            self.assertEqual(sorted(times), ['x/d/1', 'x/r/2', 'x/r/3'])
            self.assertEqual(capture_ms, {'x/r/2': 1410})  # numbers only, LIVE only
            self.assertEqual(sorted(evidence_result_times([folder])), ['x/d/1', 'x/r/2', 'x/r/3'])


class PlayableVideoTest(unittest.TestCase):
    def test_mkv_is_stream_copied_to_mp4_and_served_with_ranges(self):
        import cv2
        try:
            import av  # noqa: F401
        except ImportError:
            self.skipTest('PyAV is not installed')
        with recorded_run() as output:
            run = output / RUN
            writer = cv2.VideoWriter(str(run / 'video.mkv'), cv2.VideoWriter_fourcc(*'mp4v'), 10, (160, 96))
            for i in range(30):
                writer.write(np.full((96, 160, 3), 40 + i * 4, np.uint8))
            writer.release()
            manifest = json.loads((run / 'manifest.json').read_text(encoding='utf-8'))
            manifest['video'] = dict(status='RECORDED', video_file='video.mkv')
            (run / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
            before = digests(run)
            store = ReviewStore(output)
            cache = output.parent / 'review_cache'
            try:
                mp4 = store.playable_video(RUN)
                self.assertEqual((mp4.parent, mp4.suffix), (cache, '.mp4'))
                self.assertEqual(store.playable_video(RUN), mp4)  # cached
                self.assertEqual(digests(run), before)  # the run folder is not written
                server = ThreadingHTTPServer(('127.0.0.1', 0), handler_for(BridgeManager(output), 'test-token', store))
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                try:
                    conn = HTTPConnection('127.0.0.1', server.server_port, timeout=10)
                    host = {'Host': f'127.0.0.1:{server.server_port}'}
                    conn.request('GET', f'/api/review/video?run={RUN}', headers=dict(host, Range='bytes=10-19'))
                    response = conn.getresponse()
                    self.assertEqual(response.status, 206)
                    self.assertEqual(response.read(), mp4.read_bytes()[10:20])
                    self.assertEqual(response.getheader('Content-Range'), f'bytes 10-19/{mp4.stat().st_size}')
                    conn.request('GET', f'/api/review/video?run={RUN}', headers=host)
                    response = conn.getresponse()
                    self.assertEqual((response.status, response.getheader('Content-Type')), (200, 'video/mp4'))
                    self.assertEqual(len(response.read()), mp4.stat().st_size)
                    conn.close()
                finally:
                    server.shutdown()
                    server.server_close()
            finally:
                shutil.rmtree(cache, ignore_errors=True)


class WaveSummaryTest(unittest.TestCase):
    def test_wave_rms_ac_and_peaks_for_the_diary(self):
        """/api/review/wave (観察日記 v3 sparkline): the AC RMS (mean removed) of a DC + sine is A/sqrt(2)
        in mV, the two channels keep their order of size on the shared unit, a single-sample spike
        survives the min/max envelope, and points sets the bin count (default unchanged)."""
        import numpy as np
        from review import FS
        with recorded_run() as output:
            run = output / RUN
            n = 3 * FS
            t = np.arange(n) / FS
            ch1 = 0.5 + 0.002 * np.sin(2 * np.pi * 100 * t)    # 2 mV amplitude on 0.5 V DC
            ch2 = -0.2 + 0.010 * np.sin(2 * np.pi * 50 * t)    # 10 mV amplitude on -0.2 V DC
            spike = int(1.2345 * FS)
            ch2[spike] = -0.2 + 0.05                            # one sample, 50 mV above the baseline
            np.column_stack([ch1, ch2]).astype('<f8').tofile(run / 'samples.f64')
            store = ReviewStore(output)
            w = store.wave(RUN, 1.0, 2.0, points=60)
            self.assertEqual(len(w['t']), 60)
            self.assertEqual(w['unit'], 'mV')
            self.assertAlmostEqual(w['ch1_rms_ac'], 2 / 2 ** .5, delta=0.01)
            self.assertAlmostEqual(w['ch2_rms_ac'], 10 / 2 ** .5, delta=0.05)  # the spike adds a little
            self.assertGreater(w['ch2_rms_ac'], w['ch1_rms_ac'])
            self.assertAlmostEqual(max(w['ch2_max']), 50, delta=1)  # not averaged away
            self.assertEqual(len(store.wave(RUN, 1.0, 1.1)['t']), 2000)

    def test_windows_for_the_hour_overview(self):
        """/api/review/windows (観察日記 v6 hour overview): the live trigger windows binned to 1 s keep the
        maximum (peaks survive), a missing value stays None (not 0), masked/active are kept if any window
        was, the run's files are not changed, and without the RMS cache nothing is computed in the
        request (PENDING); with the cache the RMS is in mV. A run without trigger_windows.csv is NONE."""
        import numpy as np
        from review import FS
        with recorded_run() as output:
            run = output / RUN
            store = ReviewStore(output)
            store._low_rows = lambda path, compute=True: None  # no cache yet: the request computes nothing (no worker here)
            empty = store.windows(RUN)
            self.assertEqual(empty['source'], 'NONE')
            self.assertTrue(all(v is None for v in empty['forest_p']))
            rows = ['t_center_s,forest_p,ratio,active,masked', '0.125,,,0,0', '0.375,0.2,1.5,0,0', '0.625,0.7,4.0,1,0',
                    '0.875,0.3,2.0,0,1', '1.125,,,0,1', '2.125,0.1,0.9,0,0']
            (run / 'trigger_windows.csv').write_text('\n'.join(rows) + '\n', encoding='utf-8')
            before = digests(run)
            w = store.windows(RUN)
            self.assertEqual(w['source'], 'LIVE_RECORD')
            self.assertEqual(w['t'][:3], [0.5, 1.5, 2.5])
            self.assertEqual(w['forest_p'], [0.7, None, 0.1])  # max of the second, missing stays None
            self.assertEqual(w['ratio'], [4.0, None, 0.9])
            self.assertEqual([w['active'], w['masked']], [[1, 0, 0], [1, 1, 0]])
            self.assertEqual(w['rms_status'], 'PENDING')
            self.assertEqual(w['biological_activity'], 'UNKNOWN')
            store._low_rows = lambda path, compute=True: (np.array([0.125, 0.375, 1.125]), np.array([1e-4, 3e-4, np.nan]), np.array([2e-3, 1e-3, 5e-4]))
            w = store.windows(RUN)
            self.assertEqual([w['rms_status'], w['unit']], ['OK', 'mV'])
            self.assertEqual(w['ch2_rms'][0], 2.0)  # mV, maximum of the second
            self.assertEqual(w['ch1_rms'][0], 0.3)
            self.assertEqual([w['ch1_rms'][1], w['ch2_rms'][1]], [None, None])  # a NaN window is skipped, not 0
            self.assertEqual(digests(run), before)


class EpisodeViewTest(unittest.TestCase):
    def test_episode_cards_join_candidate_steps_shots_and_answers_read_only(self):
        manifest_extra = dict(acquisition=dict(sample_clock_reference=dict(pc_utc_before_ms=1794571200000,
                                                                           pc_utc_after_ms=1794571200000)))
        zero = '2026-11-13T12:00:0'
        with recorded_run() as output:
            run = output / RUN
            manifest = json.loads((run / 'manifest.json').read_text(encoding='utf-8'))
            manifest.update(manifest_extra, request=dict(note='test run', case_id='box-9'))
            (run / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
            (run / 'candidates.jsonl').write_text(
                json.dumps(dict(candidate_seq=1, t_start_s=1.0, t_end_s=1.4, peak_score=9.0)) + '\n' +
                json.dumps(dict(candidate_seq=2, t_start_s=2.2, t_end_s=2.4, peak_score=5.0, detector='LOWFREQ_FOREST_RATIO',
                                triggered_by=['FOREST'], forest_p=0.8, ratio=2.1)) + '\n', encoding='utf-8')
            step = dict(action='CAPTURE_FRONT', target_pose='FRONT', action_id='obs-' + 'a' * 32 + '-1',
                        reason_codes=['PASSIVE_CANDIDATE_NEW'], image_verified=True, image_url='/files/x/1.jpg',
                        frame_received_at_pc=zero + '1.900+00:00', result=dict(capture='SUCCESS'))
            lines = [dict(candidate_seq=1, status='sending', received_at_pc=zero + '1.500+00:00'),
                     dict(candidate_seq=1, status='acknowledged', observation=step, follow_ups=[dict(action='NONE')]),
                     dict(candidate_seq=2, status='acknowledged',
                          observation=dict(action='WAIT', reason_codes=['SELF_ACTUATION_RECENT']))]
            (run / 'delivery.jsonl').write_text('\n'.join(json.dumps(x) for x in lines) + '\n', encoding='utf-8')
            store = ReviewStore(output)
            store.low_dir = output / 'lowfreq-cache'  # outside RUN_RE: not listed as a run
            # 観察日記 before any cache: the low-frequency reference is computed in the background
            self.assertEqual(store.diary()['entries'][0]['low_activity'], dict(status='PENDING'))
            store.low_thread.join(30)
            self.assertEqual(store.diary()['entries'][0]['low_activity']['schema'], 'bll.lowfreq_activity.v1')
            store.annotate(RUN, dict(kind='DIG_START', t_s=0.5))
            store.annotate(RUN, dict(kind='DIG_END', t_s=1.2))
            store.annotate(RUN, dict(kind='NOISE', t_s=2.9))
            before = digests(run)
            data = store.episodes(RUN)
            self.assertEqual(digests(run), before)
            self.assertEqual((data['case_id'], data['biological_activity']), ('box-9', 'UNKNOWN'))
            self.assertEqual(data['summary'], dict(candidates=2, captures=1, waits=1, answered=2))
            first, second = data['episodes']
            self.assertEqual([(s['action'], s['pose'], s['t_s']) for s in first['steps']], [('CAPTURE_FRONT', 'FRONT', 1.9)])
            self.assertEqual(first['answers'], ['DIG'])
            self.assertEqual(second['answers'], ['NOISE'])  # point within 1 s after the candidate
            self.assertEqual(second['steps'][0]['action'], 'WAIT')
            # what started each trigger (demo): a record without triggered_by was B2
            self.assertEqual(first['trigger'], dict(detector='B2_guarded_mad', by=['B2'], forest_p=None, ratio=None, b2_score=9.0))
            self.assertEqual((second['trigger']['by'], second['trigger']['forest_p'], second['trigger']['b2_score']), (['FOREST'], 0.8, None))
            self.assertEqual(first['clip_s'], [0.0, 3.0])  # 5 s before (clamped) to the end of the run
            self.assertIsNone(first['clip_video_s'])  # no video in this run
            self.assertTrue(all(e['biological_activity'] == 'UNKNOWN' for e in data['episodes']))
            self.assertEqual(data['low_activity']['biological_activity'], 'UNKNOWN')
            self.assertIsInstance(first['low_activity'], list)
            # The 観察日記 entry of the same run: counts, verified photos, answers; read-only, LIVE only.
            # v3: the arm log gives the capture start and what the arm did after the episode
            (run / 'actuation.jsonl').write_text('\n'.join(json.dumps(x) for x in [
                dict(kind='CAPTURE_BEGIN', received_at_pc=zero + '1.700+00:00', action_id='obs-' + 'a' * 32 + '-1', pose='FRONT', candidate_seq=1),
                dict(kind='PARK_BEGIN', received_at_pc=zero + '2.000+00:00', pose='FRONT', candidate_seq=1, target_us='890'),
                dict(kind='SERVO_LOG', received_at_pc=zero + '2.100+00:00')]) + '\n', encoding='utf-8')
            before = digests(run)
            diary = store.diary()
            self.assertEqual(digests(run), before)
            self.assertEqual((diary['mock_runs'], diary['biological_activity']), (0, 'UNKNOWN'))
            entry, = diary['entries']
            self.assertEqual((entry['case_id'], entry['note'], entry['candidates'], entry['captures'], entry['waits'],
                              entry['failed'], entry['answered']), ('box-9', 'test run', 2, 1, 1, 0, 2))
            self.assertEqual(entry['answer_counts'], dict(LARVA=0, DIG=1, NOISE=1))
            self.assertEqual(entry['photos'], [dict(action_id='obs-' + 'a' * 32 + '-1', url='/files/x/1.jpg',
                                                    pose='FRONT', candidate_seq=1, time_pc=None, step=0, ai=None,
                                                    captured_pc=zero + '1.700+00:00')])
            # 観察日記 v2: candidate times and why it waited (context codes left out)
            self.assertEqual((entry['candidate_offsets_s'], entry['wait_reasons'], entry['waits_pc']),
                             ([1.0, 2.2], dict(SELF_ACTUATION_RECENT=1), [None]))
            # 観察日記 v2 timeline: what started each signal, and every decided step tied to its candidate
            self.assertEqual([(x['t_s'], x['by']) for x in entry['signals']], [(1.0, ['B2']), (2.2, ['FOREST'])])
            # v3: each method's own score, missing = None (never 0); B2 score only for a B2 trigger
            self.assertEqual([(x['forest_p'], x['ratio'], x['b2_score']) for x in entry['signals']], [(None, None, 9.0), (0.8, 2.1, None)])
            self.assertEqual([(o['seq'], o['kind'], o['pose'], o['reasons']) for o in entry['outcomes']],
                             [(entry['signals'][0]['seq'], 'PHOTO', 'FRONT', []),
                              (entry['signals'][0]['seq'], 'END', None, []),  # the closing NONE step (v3)
                              (entry['signals'][1]['seq'], 'WAIT', None, ['SELF_ACTUATION_RECENT'])])
            self.assertEqual([(a['kind'], a['seq']) for a in entry['arm']], [('CAPTURE_BEGIN', 1), ('PARK_BEGIN', 1)])  # other lines left out
            self.assertIsNone(entry['observation_mode'])  # older manifest: not recorded
            scales = diary['trigger_scales']
            self.assertEqual((scales['ratio']['threshold'], scales['b2']['threshold']), (3.0, 4.0))
            self.assertTrue(0 < scales['forest']['threshold'] < 1)
            self.assertEqual(entry['outcomes'][0]['action_id'], entry['photos'][0]['action_id'])
            manifest['origin'] = 'SYNTHETIC'
            (run / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
            self.assertEqual((store.diary()['entries'], store.diary()['mock_runs']), ([], 1))


class AiOfTest(unittest.TestCase):
    def test_model_output_for_display_only_when_present(self):
        from review import ai_of
        step = dict(vision_ai=dict(model=dict(recipe='v13b-96'), prediction=dict(
            status='MODEL_OUTPUT_UNVERIFIED', top=dict(class_name='VISIBLE_LARVA', score=93))))
        self.assertEqual(ai_of(step), dict(class_name='VISIBLE_LARVA', score=93, recipe='v13b-96'))
        self.assertIsNone(ai_of(dict(vision_ai=dict(prediction=dict(status='MODEL_NOT_VERIFIED')))))
        self.assertIsNone(ai_of(dict()))


class PageScriptTest(unittest.TestCase):
    def test_bridge_page_scripts_parse(self):
        """A syntax error stops the whole page (e.g. stuck at 'AD3を確認中'); check with node."""
        import re
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        folder = ROOT / 'captures/test_tmp' / ('page-check-' + uuid.uuid4().hex)
        folder.mkdir(parents=True)
        try:
            pages = [Path(__file__).with_name('index.html'), Path(__file__).with_name('review.html'),
                     Path(__file__).with_name('episodes.html'), Path(__file__).with_name('demo.html'),
                     Path(__file__).with_name('diary.html'), Path(__file__).with_name('diary_v2.html'),
                     Path(__file__).with_name('diary_v3.html'), Path(__file__).with_name('diary_v4.html'), Path(__file__).with_name('diary_v5.html'), Path(__file__).with_name('diary_v6.html'), Path(__file__).with_name('diary_v7.html'), ROOT / 'host' / 'vision_capture' / 'index.html']
            for file in pages:
                name = file.parent.name + '-' + file.name
                page = file.read_text(encoding='utf-8')
                for i, script in enumerate(re.findall(r'<script>(.*?)</script>', page, re.S)):
                    path = folder / f'{name}.{i}.js'
                    path.write_text(script, encoding='utf-8')
                    result = subprocess.run([node, '--check', str(path)], capture_output=True, text=True)
                    self.assertEqual(result.returncode, 0, f'{name} script {i}: {result.stderr[:400]}')
        finally:
            shutil.rmtree(folder)

    def test_demo_timeline_follows_the_recorded_times(self):
        """/demo: the 6-step marks of an episode come from the run's own times (candidate span,
        arm MOVE/PARK spans, capture times); a WAIT lights 判断 only; wording keeps UNKNOWN."""
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        module = (ROOT / 'host/web/demo/timeline.js').as_uri()
        script = ('import(process.argv[1]).then(m=>{'
                  'globalThis.BllObservationView=require(process.argv[2]);'
                  'const ep={t_start_s:10,t_end_s:11,clip_s:[5,30],ch2_x:4,ch1_x:1.2,delivery:"acknowledged",steps:['
                  '{action:"CAPTURE_TOP",action_id:"a1",pose:"TOP",reason_codes:["PASSIVE_CANDIDATE_NEW","TOP_NOT_RECENTLY_OBSERVED"],capture:"SUCCESS",t_s:14,ai:{class_name:"VISIBLE_LARVA",score:93,recipe:"v13b-96"}},'
                  '{action:"CAPTURE_BACK",action_id:"a2",pose:"BACK",reason_codes:["EPISODE_FOLLOW_UP"],capture:"FAILED",t_s:18}]};'
                  'const spans=[{kind:"MOVE",action_id:"a1",pose:"TOP",t0_s:11.2,t1_s:13.2},'
                  '{kind:"MOVE",action_id:"a2",pose:"BACK",t0_s:15.5,t1_s:17.4},{kind:"PARK",t0_s:19,t1_s:21.5}];'
                  'const marks=m.buildTimeline(ep,spans);'
                  'const wait=m.buildTimeline({t_start_s:3,t_end_s:4,clip_s:[0,10],steps:[{action:"WAIT",reason_codes:["SELF_ACTUATION_RECENT"]}]},[]);'
                  'console.log(JSON.stringify({marks:marks.map(x=>[x.t,x.kind]),at:[9,10.5,12,13.5,14.5,15,17.6,20,22].map(t=>m.stagesOf(m.markAt(marks,t))),'
                  'why:ep.steps.map(m.whyText),result:[m.resultText(ep,marks[4]),m.resultText(ep,marks[8]),m.resultText(ep,marks[10])],done:[m.doneStages(marks,marks[4]).sort(),m.doneStages(marks,marks[6]).sort()],'
                  'wait:wait.map(x=>x.kind),waitStages:m.stagesOf(m.markAt(wait,5)),waitWhy:m.whyText({action:"WAIT",reason_codes:["SELF_ACTUATION_RECENT"]}),'
                  'trig:[m.triggerText({trigger:{detector:"B2_guarded_mad",by:["B2"],b2_score:14.93}}),'
                  'm.triggerText({detector:"LOWFREQ_FOREST_RATIO",triggered_by:["FOREST","RATIO_3"],forest_p:0.712,ratio:3.44}),'
                  'm.triggerText({detector:"B2_guarded_mad",peak_score:6}),m.triggerText({steps:[]})],'
                  'band:m.triggerOf({detector:"LOWFREQ_FOREST_RATIO",triggered_by:["RATIO_3"]}).band,'
                  'label:m.episodeLabel({t_start_s:3,steps:[],trigger:{detector:"B2_guarded_mad",by:["B2"]}},0,x=>String(x)),'
                  'stay:(()=>{const s0={action:"CAPTURE_BACK",pose:"BACK",reason_codes:["PASSIVE_CANDIDATE_NEW","LARVA_LAST_SEEN_HERE"],capture:"SUCCESS",ai:{class_name:"BACKGROUND",score:70}};'
                  'const s1={action:"CAPTURE_FRONT",pose:"FRONT",reason_codes:["EPISODE_FOLLOW_UP","FRONT_NOT_RECENTLY_OBSERVED"],capture:"SUCCESS"};'
                  'const e={steps:[s0,s1]};const f0={...s0,action:"CAPTURE_FRONT",pose:"FRONT",t_s:5},fe={t_start_s:1,t_end_s:2,steps:[f0]};'
                  'return [m.whyText(s0,e),m.whyText(s1,e),m.whyText(s1),m.whyText(f0,fe),m.resultText(fe,{kind:"DECIDE",step:0,pose:"FRONT"}),'
                  'm.episodeLabel(fe,0,String),m.staysPut(s0,e)]})()}))})')
        result = subprocess.run([node, '-e', script, module, str(Path(__file__).with_name('observation_view.js'))],
                                capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr[:600])
        out = json.loads(result.stdout)
        self.assertEqual(out['marks'], [[10, 'SENSE'], [11, 'DECIDE'], [11.2, 'MOVE'], [13.2, 'CAPTURE'], [14, 'RESULT'],
                                        [14.75, 'DECIDE'], [15.5, 'MOVE'], [17.4, 'CAPTURE'], [18, 'RESULT'],
                                        [19, 'PARK'], [21.5, 'END']])
        self.assertEqual(out['at'], [[], [1], [4], [5], [6], [2, 3], [5], [4], []])
        self.assertEqual(out['why'][0], '上からはしばらく見ていないので、上から確認します')
        self.assertEqual(out['why'][1], '同じ揺れの続きとして、後ろからも確認します')
        self.assertIn('画像AI：幼虫が見えた（確度 93）', out['result'][0])  # model output on the demo (no 参考 since 2026-11-23)
        self.assertEqual(out['result'][2], '画像AI：上からの写真に幼虫が写っていると判定（確度 93）')
        self.assertIn('いない、という意味ではありません', out['result'][1])
        self.assertEqual(out['done'], [[1, 2, 3, 4, 5], [1, 2, 3]])  # passed stages of the current decide cycle
        self.assertEqual(out['wait'], ['SENSE', 'WAIT', 'END'])
        self.assertEqual(out['waitStages'], [2, 3])
        self.assertEqual(out['waitWhy'], 'カメラを動かした直後なので、少し待っています')
        # the trigger that started the scene (B2 or the 1-40 Hz forest/ratio), from the record
        self.assertEqual(out['trig'], ['きっかけ：B2（300–1500 Hz の短い振動・スコア 14.9）',
                                       'きっかけ：1–40 Hz の低周波（フォレスト 確率 0.71・比 ×3.4）',
                                       'きっかけ：B2（300–1500 Hz の短い振動・スコア 6.0）', ''])
        self.assertEqual(out['band'], 'low')
        self.assertTrue(out['label'].endswith('きっかけ B2'))
        # 0.18.0: back to where the image AI saw the larva; not seen there -> look elsewhere
        self.assertEqual(out['stay'], ['前回幼虫が見えた後ろから、もう一度確認します',
                                       '後ろからは見えなくなったので、前から探します',
                                       '同じ揺れの続きとして、前からも確認します',
                                       # FRONT is home: no arm move, said as a decision
                                       '前回幼虫が見えた前から、アームを動かさずにもう一度確認します',
                                       'このまま前から撮影します（アームは動かしません）',
                                       '#1  1  撮影 1 方向（前）  ・ 動かずに確認', False])

    def test_demo_flow_path_follows_the_marks(self):
        """/demo state-transition diagram: the path comes from the episode marks, with the follow-up
        loop (REC -> 続けて見る？ -> MEM), the park and the WAIT short loop back to monitoring."""
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        flow = (ROOT / 'host/web/demo/flow.js').as_uri()
        script = ('import(process.argv[1]).then(f=>{'
                  'const k=["SENSE","DECIDE","MOVE","CAPTURE","RESULT","DECIDE","MOVE","CAPTURE","RESULT","PARK","END"];'
                  'const marks=k.map((kind,i)=>({t:i,kind}));const wait=["SENSE","WAIT","END"].map((kind,i)=>({t:i,kind}));'
                  'console.log(JSON.stringify({r:f.flowPath(marks,marks[4]),d:f.flowPath(marks,marks[5]).slice(-4),'
                  'e:f.flowPath(marks,marks[10]).slice(-4),w:f.flowPath(wait,wait[2]),none:f.flowPath(marks,null),'
                  't:f.flowTimes(marks),edges:f.FLOW_EDGES.map(e=>e[0]+">"+e[1])}))})')
        result = subprocess.run([node, '-e', script, flow], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr[:600])
        out = json.loads(result.stdout)
        self.assertEqual(out['r'], ['MON', 'SEN', 'MEM', 'DEC', 'ACT', 'OBS', 'REC'])
        self.assertEqual(out['d'], ['REC', 'FOL', 'MEM', 'DEC'])
        self.assertEqual(out['e'], ['REC', 'FOL', 'HOME', 'MON'])
        self.assertEqual(out['w'], ['MON', 'SEN', 'MEM', 'DEC', 'WAIT', 'MON'])
        self.assertEqual(out['none'], ['MON'])
        self.assertEqual((out['t']['SEN'], out['t']['ACT'], out['t']['FOL'], out['t']['HOME']), (0, 2, 5, 9))
        path = out['r'] + ['FOL', 'MEM', 'DEC', 'WAIT', 'MON']
        for a, b in zip(path, path[1:]):  # every step of a path is a drawn edge
            self.assertIn(f'{a}>{b}', out['edges'])

    def test_demo_memory_history_and_state_come_from_the_records(self):
        """/demo memory panel: the history is the run's records in time order; the state is a count/age
        summary; which state a decision used comes only from the XIAO's reason codes."""
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        mem = (ROOT / 'host/web/demo/memory.js').as_uri()
        script = ('import(process.argv[1]).then(m=>{'
                  'const ep={candidate_seq:1,t_start_s:10,t_end_s:11,steps:['
                  '{action:"CAPTURE_FRONT",action_id:"a1",pose:"FRONT",reason_codes:["FRONT_NOT_RECENTLY_OBSERVED"],capture:"SUCCESS",t_s:14},'
                  '{action:"CAPTURE_TOP",action_id:"a2",pose:"TOP",reason_codes:["EPISODE_FOLLOW_UP","FRONT_RECENTLY_CHECKED"],capture:"FAILED",t_s:18}]};'
                  'const arm=[{kind:"MOVE",action_id:"a2",pose:"TOP",t0_s:15,t1_s:17},{kind:"PARK",t0_s:19,t1_s:21}];'
                  'const h=m.buildHistory([ep],arm);const s=m.stateAt(h,arm,20,ep,null);'
                  'console.log(JSON.stringify({kinds:h.map(x=>x.kind),front:s.views.FRONT,top:s.views.TOP,back:s.views.BACK,'
                  'fail:s.failures,arm:s.arm,epi:s.episode,used:m.codesOf(h,16,1)}))})')
        result = subprocess.run([node, '-e', script, mem], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr[:600])
        out = json.loads(result.stdout)
        self.assertEqual(out['kinds'], ['SENSE', 'DECIDE', 'RESULT', 'DECIDE', 'RESULT', 'PARK'])
        self.assertEqual(out['front'], dict(age=6, ok=True))
        self.assertEqual(out['top'], dict(age=2, ok=False))
        self.assertIsNone(out['back'])
        self.assertEqual(out['fail'], 1)
        self.assertEqual(out['arm'], dict(moving=True, kind='PARK'))  # parking at t=20 (no pose on this span)
        self.assertEqual(out['epi'], dict(seq=1, done=2, planned=2))
        self.assertEqual(out['used']['codes'], ['EPISODE_FOLLOW_UP', 'FRONT_RECENTLY_CHECKED'])

    def test_demo_live_state_follows_the_bridge_snapshot(self):
        """/demo LIVE: the mark comes from the bridge state - detector inside an event, the
        candidate being sent, the arm lines the XIAO printed, then its stored answer."""
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        module = (ROOT / 'host/web/demo/live.js').as_uri()
        script = ('import(process.argv[1]).then(m=>{'
                  'const cand={candidate_seq:3,t_start_s:20,t_end_s:21,context:{ch2_x:5,ch1_x:1.1}};'
                  'const base={running:true,forwarding:true,elapsed_s:22,detector_state:"MONITORING",candidates:[cand],observations:[],arm_live:[]};'
                  'const obs=[{candidate_seq:3,action:"CAPTURE_TOP",action_id:"a",target_pose:"TOP",reason_codes:["TOP_NOT_RECENTLY_OBSERVED"],'
                  'result:{capture:"SUCCESS"},image_url:"/x.jpg",image_verified:true}];'
                  'const k=s=>{const r=m.liveState(s);return r.mark&&r.mark.kind};'
                  'console.log(JSON.stringify({'
                  'stopped:k({...base,running:false}),sense:k({...base,detector_state:"CANDIDATE"}),'
                  'pending:k({...base,delivering:3}),move:m.liveState({...base,delivering:3,arm_live:[{kind:"MOVE_BEGIN",pose:"TOP"}]}).mark,'
                  'capture:k({...base,delivering:3,arm_live:[{kind:"MOVE_BEGIN",pose:"TOP"},{kind:"CAPTURE_BEGIN",pose:"TOP"}]}),'
                  'park:k({...base,delivering:3,observations:obs,arm_live:[{kind:"PARK_BEGIN"}]}),'
                  'result:m.liveState({...base,observations:obs},22),later:k({...base,observations:obs,elapsed_s:40},22),'
                  'unsent:m.liveState({...base,forwarding:false}).mark,'
                  'wait:k({...base,observations:[{candidate_seq:3,action:"WAIT",reason_codes:["SELF_ACTUATION_RECENT"]}]},22),'
                  'unverified:m.stepOf({...obs[0],image_verified:false}).image_url}))})')
        result = subprocess.run([node, '-e', script, module], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr[:600])
        out = json.loads(result.stdout)
        self.assertIsNone(out['stopped'])
        self.assertEqual(out['sense'], 'SENSE')
        self.assertEqual(out['pending'], 'DECIDE')
        self.assertEqual(out['move'], {'kind': 'MOVE', 'pose': 'TOP'})
        self.assertEqual(out['capture'], 'CAPTURE')
        self.assertEqual(out['park'], 'PARK')
        self.assertEqual(out['result']['mark'], {'kind': 'RESULT', 'step': 0, 'pose': 'TOP'})
        self.assertEqual(out['result']['ep']['steps'][0]['image_url'], '/x.jpg')
        self.assertEqual(out['result']['ep']['ch2_x'], 5)
        self.assertIsNone(out['later'])  # back to watching after the hold time
        self.assertEqual(out['unsent'], {'kind': 'DECIDE', 'none': True, 'pending': False})
        self.assertEqual(out['wait'], 'WAIT')
        self.assertIsNone(out['unverified'])  # an image without a matching XIAO hash is not shown

    def test_diary_sentences_count_records_and_keep_unknown(self):
        """/diary: the sentence of an entry only counts what the records hold; human photo
        labels are summarised as human checks; days are newest first, entries oldest first."""
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        module = (ROOT / 'host/web/diary/text.js').as_uri()
        script = ('import(process.argv[1]).then(m=>{'
                  'const e={run:"r1",started_at_pc:"2026-11-14T15:56:57+00:00",duration_s:72,candidates:3,forwarded:true,captures:3,failed:1,waits:1,'
                  'answered:2,answer_counts:{LARVA:1,DIG:0,NOISE:1},photos:[{action_id:"a",pose:"FRONT"},{action_id:"b",pose:"TOP"},{action_id:"c",pose:"TOP"}]};'
                  'const labels={a:{label:"larva_visible"},b:{label:"background"},c:{label:"unreviewed"}};'
                  'const e2={...e,run:"r2",started_at_pc:"2026-11-14T16:30:00+00:00",candidates:0,photos:[]};'
                  'const e3={...e,run:"r3",started_at_pc:"2026-11-13T10:00:00+00:00",forwarded:false,captures:0,failed:0,waits:0,answered:0,photos:[]};'
                  'const days=m.groupByDay([e2,e,e3]);'
                  'console.log(JSON.stringify({s:m.entrySentence(e,labels),quiet:m.entrySentence(e2),unsent:m.entrySentence(e3),'
                  'days:days.map(d=>[d.key,d.entries.map(x=>x.run),d.totals.candidates]),title:days[0].title,dur:[m.duration(72),m.duration(5400)]}))})')
        result = subprocess.run([node, '-e', script, module], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr[:600])
        out = json.loads(result.stdout)
        self.assertEqual(out['s'], '気になる揺れが 3 回ありました。前・上から写真を 3 枚撮りました。1 回は撮影できませんでした。'
                                   '1 回は撮らずに待ちました。振り返りで 2 回を答え合わせ済み（幼虫活動 1・外乱（声・物音） 1）。'
                                   '写真は人が 2 枚確認し、幼虫が見えたのは 1 枚でした。')
        self.assertEqual(out['quiet'], '静かでした。気になる揺れはありませんでした。')
        self.assertIn('送っていないため、撮影はしていません', out['unsent'])
        self.assertEqual(out['days'], [['2026-11-15', ['r1', 'r2'], 3], ['2026-11-13', ['r3'], 3]])  # JST dates
        self.assertIn('11月15日', out['title'])
        self.assertEqual(out['dur'], ['1分12秒', '1時間30分'])
        for text in (out['s'], out['quiet'], out['unsent']):
            self.assertNotIn('幼虫が動', text)
            self.assertNotIn('いません。', text.replace('撮影はしていません。', ''))

    def test_diary_v2_days_photos_and_hours(self):
        """/diary-v2: days are JST and split at midnight; signals and photos are counted at their own
        time (unique photo ids); the representative photos are human-visible ones, first one per
        episode; the image AI is kept apart; an hour without measurement is not zero signals."""
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        module = (ROOT / 'host/web/diary_v2/text.js').as_uri()
        script = ('import(process.argv[1]).then(m=>{'
                  # 23:50 JST for 20 min: crosses midnight; one signal each side; 4 photos, one repeated
                  'const ph=(id,t,seq,step,ai)=>({action_id:id,url:"/"+id,pose:"TOP",candidate_seq:seq,time_pc:t,step,ai});'
                  'const A={class_name:"VISIBLE_LARVA",score:95};'
                  'const e={run:"r1",started_at_pc:"2026-11-23T14:50:00+00:00",duration_s:1200,candidates:2,candidate_offsets_s:[60,900],'
                  'waits_pc:["2026-11-23T15:05:00+00:00"],photos:[ph("a","2026-11-23T14:51:05+00:00",1,0,A),ph("b","2026-11-23T15:00:30+00:00",2,0,A),'
                  'ph("c","2026-11-23T15:00:45+00:00",2,1,null),ph("d","2026-11-23T15:01:00+00:00",2,2,A),ph("a","2026-11-23T14:51:05+00:00",1,0,A)]};'
                  'const labels={a:{label:"larva_visible"},b:{label:"larva_visible"},c:{label:"background"},d:{label:"unreviewed"}};'
                  'const days=m.buildDays([e]);const keys=m.dayKeys(days);const d1=days.get("2026-11-23"),d2=days.get("2026-11-24");'
                  'const c2=m.photoCounts(d2.photos,labels);const h1=m.hourly(d1),h2=m.hourly(d2);'
                  'console.log(JSON.stringify({keys,min:[d1.measuredMs/6e4,d2.measuredMs/6e4],sig:[d1.signals.length,d2.signals.length],'
                  'photos:[d1.photos.map(p=>p.action_id),d2.photos.map(p=>p.action_id)],waits:[d1.waits,d2.waits],c2,'
                  'rep:m.representative(d2.photos,labels).picked.map(p=>p.action_id),ai:m.aiOnly(d2.photos,labels).map(p=>p.action_id),'
                  'h1:[h1[22].measuredMin,h1[23].measuredMin,h1[23].signals],h2:[h2[0].measuredMin,h2[0].signals,h2[1].measuredMin],'
                  's:m.daySentence(d2,c2),quiet:m.daySentence({...d2,signals:[]},{total:0,visible:0,unchecked:0}),none:m.daySentence(null),'
                  'rec:m.recordSentence({...e,candidates:0}),prev:m.shiftDay("2026-11-24",-1)}))})')
        result = subprocess.run([node, '-e', script, module], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr[:600])
        out = json.loads(result.stdout)
        self.assertEqual(out['keys'], ['2026-11-24', '2026-11-23'])  # newest first, JST
        self.assertEqual(out['min'], [10, 10])  # 23:50-24:00 and 00:00-00:10
        self.assertEqual(out['sig'], [1, 1])
        self.assertEqual(out['photos'], [['a'], ['b', 'c', 'd']])  # the repeated id is counted once
        self.assertEqual(out['waits'], [0, 1])
        self.assertEqual(out['c2'], dict(total=3, visible=1, checked=2, unchecked=1, aiVisible=2, aiOnly=1))
        self.assertEqual(out['rep'], ['b'])  # human-visible only
        self.assertEqual(out['ai'], ['d'])  # AI "visible", no human check: apart, never promoted
        self.assertEqual(out['h1'], [0, 10, 1])  # hour 22 not measured (0 min), not "0 signals"
        self.assertEqual(out['h2'], [10, 1, 0])
        self.assertIn('活動の合図が 1 回記録され、写真を 3 枚撮影しました。', out['s'])
        self.assertIn('人が幼虫を確認した写真が 1 枚あります。', out['s'])
        self.assertIn('まだ確認されていません', out['s'])
        self.assertIn('計測中、活動の合図は記録されませんでした。', out['quiet'])
        self.assertEqual(out['none'], 'この日の計測記録はありません。')
        self.assertEqual(out['rec'], '計測中、活動の合図は記録されませんでした。')
        self.assertEqual(out['prev'], '2026-11-23')
        for text in (out['s'], out['quiet'], out['rec']):
            for word in ('静か', '幼虫が動', '活動がなかった', '元気', '異常なし'):
                self.assertNotIn(word, text)

    def test_diary_v2_timeline_signals_with_their_steps(self):
        """/diary-v2 時系列: signals of the day in time order, each with its steps (photo, wait) in step
        order; the gap to the previous signal says when unmeasured time lies between; a signal of the
        previous day is left out; measured spans closer than a minute are joined."""
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        module = (ROOT / 'host/web/diary_v2/text.js').as_uri()
        script = ('import(process.argv[1]).then(m=>{'
                  # run A 10:00-10:10 JST, run B 10:10:30-10:20 (joined), run C 12:00-12:05 (after a gap)
                  'const run=(id,start,dur,sig,out,ph)=>({run:id,started_at_pc:start,duration_s:dur,forwarded:true,signals:sig,outcomes:out,photos:ph});'
                  'const A=run("A","2026-11-18T01:00:00+00:00",600,[{seq:1,t_s:60,by:["B2"]},{seq:2,t_s:300,by:["FOREST","RATIO_3"]}],'
                  '[{seq:1,step:1,kind:"PHOTO",action_id:"a2",pose:"TOP",time_pc:"2026-11-18T01:01:08+00:00"},'
                  '{seq:1,step:0,kind:"PHOTO",action_id:"a1",pose:"FRONT",time_pc:"2026-11-18T01:01:03+00:00"},'
                  '{seq:2,step:0,kind:"WAIT",reasons:["SELF_ACTUATION_RECENT"],time_pc:"2026-11-18T01:05:01+00:00"}],'
                  '[{action_id:"a1",url:"/a1",pose:"FRONT",candidate_seq:1,time_pc:"2026-11-18T01:01:03+00:00"},'
                  '{action_id:"a2",url:"/a2",pose:"TOP",candidate_seq:1,time_pc:"2026-11-18T01:01:08+00:00"}]);'
                  'const B=run("B","2026-11-18T01:10:30+00:00",570,[{seq:1,t_s:30,by:["B2"]}],[],[]);'
                  'const C=run("C","2026-11-18T03:00:00+00:00",300,[{seq:1,t_s:10,by:[]}],[{seq:1,step:0,kind:"FAILED",pose:"BACK"}],[]);'
                  # a run of the day before: its signal is not on 11-18
                  'const P=run("P","2026-11-17T14:00:00+00:00",120,[{seq:1,t_s:5,by:["B2"]}],[],[]);'
                  'const d=m.buildDays([A,B,C,P]).get("2026-11-18");const tl=m.dayTimeline(d);'
                  'console.log(JSON.stringify({spans:tl.spans.length,sig:tl.signals.map(s=>[s.run,s.sinceMs==null?null:s.sinceMs/1e3,s.acrossBreak,s.hour,'
                  's.steps.map(x=>x.kind+":"+(x.photo?x.photo.action_id:"-"))]),'
                  'gap:[m.gapText(45e3),m.gapText(192e3),m.gapText(6300e3)],by:m.triggerText(["FOREST","RATIO_3"])}))})')
        result = subprocess.run([node, '-e', script, module], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr[:600])
        out = json.loads(result.stdout)
        self.assertEqual(out['spans'], 2)  # A and B joined (30 s apart), C separate
        self.assertEqual(out['sig'], [
            ['A', None, False, 10, ['PHOTO:a1', 'PHOTO:a2']],  # steps in step order, photos joined by id
            ['A', 240, False, 10, ['WAIT:-']],
            ['B', 360, False, 10, []],  # same joined span: not across a break
            ['C', 6550, True, 12, ['FAILED:-']]])  # unmeasured time lies between
        self.assertEqual(out['gap'], ['45秒', '3分12秒', '1時間45分'])
        self.assertEqual(out['by'], '振動AI（1–40 Hz）・揺れの比')

    def test_diary_v3_ai_human_highlight_steps_and_scores(self):
        """/diary-v2 (v3 brief): the image AI shows the class it chose with THAT class's score (visible 98
        and not-visible 98 never look alike, no 100 - score); missing/out-of-range are not values; the
        highlight keeps human-visible, AI candidates no human checked (a human 'not visible' is never one)
        and the rest apart; steps are executed facts with the arm's park/stay from the log; trigger
        scores stay on their own scales and a missing score is not 0."""
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        module = (ROOT / 'host/web/diary_v2/text.js').as_uri()
        script = ('import(process.argv[1]).then(m=>{'
                  'const V=s=>({class_name:"VISIBLE_LARVA",score:s}),N=s=>({class_name:"NO_VISIBLE_LARVA",score:s});'
                  'const ai=[V(98),N(98),null,V(120),{class_name:"X",score:5},V(0),V(79)].map(a=>{const v=m.aiView(a);return [v.state,v.label,v.score??null,!!v.candidate]});'
                  'const P=(id,seq,t,a,pose)=>({action_id:id,run:"r",candidate_seq:seq,ms:t,ai:a,pose,url:"/"+id});'
                  'const photos=[P("h2",2,20,N(90),"TOP"),P("h1",1,10,V(60),"FRONT"),P("h1b",1,11,V(90),"TOP"),P("a1",3,30,V(98),"BACK"),'
                  'P("x1",4,40,V(99),"BACK"),P("o1",5,50,N(99),"FRONT")];'
                  'const labels={h1:{label:"larva_visible"},h1b:{label:"larva_visible"},h2:{label:"larva_visible"},x1:{label:"background"}};'
                  'const g=m.highlightGroups(photos,labels,6);'
                  'const hv=["h1","x1","o1"].map(id=>m.humanView({action_id:id},labels).state);'
                  # steps: candidate 3 photographed TOP (not visible) then BACK (visible 98) -> stops; arm stays (no park),
                  # the next signal of the run is taken from BACK without a move; candidate 4 ends by budget and parks
                  'const ph=(id,pose,a)=>({kind:"PHOTO",pose,action_id:id,photo:{action_id:id,pose,ai:a}});'
                  'const s3={run:"r",seq:3,steps:[ph("t3","TOP",N(94)),ph("b3","BACK",V(98))]};'
                  'const s4={run:"r",seq:4,steps:[ph("b4","BACK",V(99)),ph("f4","FRONT",N(98)),ph("t4","TOP",N(96)),{kind:"END",reasons:["EPISODE_BUDGET_EXHAUSTED"]}]};'
                  'const s5={run:"r",seq:5,steps:[{kind:"WAIT",reasons:["SELF_ACTUATION_RECENT"]}]};'
                  'const T=s=>"2026-11-23T20:38:"+String(s).padStart(2,"0")+"+00:00",A=(kind,s,id,pose,seq)=>({kind,time_pc:T(s),action_id:id,pose,seq});'
                  'const entry={arm:[A("MOVE_BEGIN",1,"t3","TOP",3),A("CAPTURE_BEGIN",2,"t3","TOP",3),A("MOVE_BEGIN",3,"b3","BACK",3),A("CAPTURE_BEGIN",4,"b3","BACK",3),'
                  'A("CAPTURE_BEGIN",10,"b4","BACK",4),A("MOVE_BEGIN",11,"f4","FRONT",4),A("CAPTURE_BEGIN",12,"f4","FRONT",4),A("MOVE_BEGIN",13,"t4","TOP",4),'
                  'A("CAPTURE_BEGIN",14,"t4","TOP",4),A("PARK_BEGIN",15,undefined,"FRONT",5)]};'
                  'const e3=m.episodeSteps(s3,entry,s4),e4=m.episodeSteps(s4,entry,s5),e5=m.episodeSteps(s5,entry,null),e0=m.episodeSteps(s3,{arm:[]},s4);'
                  'const sc=m.signalScores({by:["FOREST"],forest_p:0.597,ratio:2.7,b2_score:null},{forest:{threshold:0.5781},ratio:{threshold:3},b2:{threshold:4}});'
                  'const sb=m.signalScores({by:["B2"],forest_p:null,ratio:null,b2_score:40},{b2:{threshold:4}});'
                  'const d={key:"2026-11-24",photos:[{...P("h1",1,0,V(60)),ms:Date.parse("2026-11-24T05:10:00+09:00")},'
                  '{...P("a1",3,0,V(98)),ms:Date.parse("2026-11-24T05:20:00+09:00")},{...P("o1",5,0,N(99)),ms:Date.parse("2026-11-24T05:40:00+09:00")}]};'
                  'const bins=m.photoBins(d,labels,30);'
                  'const pt=[m.photoTime({captured_pc:"2026-11-24T00:00:01+00:00",time_pc:"2026-11-24T00:00:20+00:00"},0).basis,m.photoTime({time_pc:"2026-11-24T00:00:20+00:00"},0).basis,m.photoTime({},5)];'
                  'console.log(JSON.stringify({ai,g:{human:g.human.map(p=>p.action_id),ai:g.ai.map(p=>p.action_id),other:g.other.map(p=>p.action_id),counts:g.counts},hv,'
                  'e3:[e3.steps.length,e3.end.code,e3.after&&e3.after.code,e3.after&&e3.after.pose,e3.after&&e3.after.reused],'
                  'e4:[e4.end.code,e4.after&&e4.after.code],e5:[e5.end.code,e5.steps[0].waitType,e5.after],e0:e0.after,'
                  'sc:sc.map(s=>[s.key,s.value,s.threshold,s.triggered,Math.round(s.pct)]),sb:sb.map(s=>[s.key,s.over,s.pct]),'
                  'bins:[bins[10],bins[11]],pt}))})')
        result = subprocess.run([node, '-e', script, module], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr[:600])
        out = json.loads(result.stdout)
        self.assertEqual(out['ai'], [['visible', '可視判定', 98, True], ['not_visible', '非可視判定', 98, False],
                                     ['none', '判定なし', None, False], ['error', '値が範囲外', None, False],
                                     ['error', '不明なクラス', None, False], ['visible', '可視判定', 0, False],  # 0 is a value
                                     ['visible', '可視判定', 79, False]])  # below 80: not a candidate
        self.assertEqual(out['g']['human'], ['h1', 'h2', 'h1b'])  # first per episode, then the rest; by time
        self.assertEqual(out['g']['ai'], ['a1'])  # x1: AI visible but a human said not visible -> not a candidate
        self.assertEqual(out['g']['other'], ['x1', 'o1'])
        self.assertEqual(out['hv'], ['visible', 'not_visible', 'unreviewed'])
        self.assertEqual(out['e3'], [2, 'AI_VISIBLE', 'STAYED', 'BACK', True])  # held at BACK, re-taken without a move
        self.assertEqual(out['e4'], ['BUDGET', 'PARK'])  # by time: the park line names a later signal (seq 5)
        self.assertEqual(out['e5'], ['WAITED', 'SUPPRESS', None])  # a held-back answer, not a position hold
        self.assertIsNone(out['e0'])  # no arm log: nothing said about the arm
        self.assertEqual(out['sc'], [['forest', 0.597, 0.5781, True, 60], ['ratio', 2.7, 3, False, 23]])  # no b2 entry: missing, not 0
        self.assertEqual(out['sb'], [['b2', True, 100]])  # above the bar range: kept, marked over
        self.assertEqual(out['bins'], [dict(i=10, human=1, ai=1, other=0), dict(i=11, human=0, ai=0, other=1)])
        self.assertEqual(out['pt'], ['CAPTURE', 'DECISION_RECEIPT', dict(ms=5, basis='RUN_START')])

    def test_diary_v3_short_wording_same_reading(self):
        """/diary-v3 = /diary-v2 with short wording for keepers: the same states, groups, codes and
        numbers for the same inputs; only the words differ (AI stays marked as AI, an unchecked photo
        says nothing about a human check, no larva detection wording)."""
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        script = ('Promise.all([import(process.argv[1]),import(process.argv[2])]).then(ms=>{const out=ms.map(m=>{'
                  'const V=s=>({class_name:"VISIBLE_LARVA",score:s}),N=s=>({class_name:"NO_VISIBLE_LARVA",score:s});'
                  'const ai=[V(98),N(98),null,V(120),{class_name:"X",score:5},V(79)].map(a=>m.aiView(a));'
                  'const labels={h:{label:"larva_visible"},b:{label:"background"}};'
                  'const hv=["h","b","u"].map(id=>m.humanView({action_id:id},labels));'
                  'const P=(id,seq,t,a)=>({action_id:id,run:"r",candidate_seq:seq,ms:t,ai:a,pose:"TOP",url:"/"+id});'
                  'const g=m.highlightGroups([P("h",1,10,N(90)),P("a",2,20,V(98)),P("o",3,30,N(99))],labels,6);'
                  'const ph=(id,pose,a)=>({kind:"PHOTO",pose,action_id:id,photo:{action_id:id,pose,ai:a}});'
                  'const T=s=>"2026-11-23T20:38:"+String(s).padStart(2,"0")+"+00:00";'
                  'const entry={arm:[{kind:"CAPTURE_BEGIN",time_pc:T(2),action_id:"t",pose:"TOP"},{kind:"CAPTURE_BEGIN",time_pc:T(4),action_id:"b",pose:"BACK"},{kind:"PARK_BEGIN",time_pc:T(6),pose:"FRONT"}]};'
                  'const e=m.episodeSteps({run:"r",seq:1,steps:[ph("t","TOP",N(94)),ph("b","BACK",V(98))]},entry,null);'
                  'const sc=m.signalScores({by:["FOREST"],forest_p:0.597,ratio:2.7,b2_score:5},{forest:{threshold:0.5781},ratio:{threshold:3},b2:{threshold:4}});'
                  'return {same:{ai:ai.map(v=>[v.state,v.score??null,!!v.candidate]),hv:hv.map(v=>v.state),g:[g.human,g.ai,g.other].map(x=>x.map(p=>p.action_id)),'
                  'e:[e.end.code,e.after.code,e.after.pose],sc:sc.map(x=>[x.key,x.value,x.threshold,x.triggered,x.pct,x.thrPct])},'
                  'words:{ai:ai.map(v=>v.text),hv:hv.map(v=>v.text),end:e.end.text,after:e.after.text,sc:sc.map(x=>x.name+" "+x.text),by:m.triggerText(["FOREST","RATIO_3","B2"])}}});'
                  'console.log(JSON.stringify(out))})')
        mods = [(ROOT / f'host/web/{d}/text.js').as_uri() for d in ('diary_v2', 'diary_v3')]
        result = subprocess.run([node, '-e', script, *mods], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr[:600])
        v2, v3 = json.loads(result.stdout)
        self.assertEqual(v2['same'], v3['same'])  # the same reading, only the words differ
        w = v3['words']
        self.assertEqual(w['ai'], ['AI 写っている 98', 'AI 写っていない 98', 'AI 判定なし', 'AI 判定なし', 'AI 判定なし', 'AI 写っている 79'])
        self.assertEqual(w['hv'], ['人が確認：写っている', '人が確認：写っていない', ''])  # unchecked: nothing said
        self.assertEqual([w['end'], w['after']], ['写っていたので終了', 'カメラは前へ戻る'])
        self.assertEqual(w['sc'], ['振動AI 0.60', '揺れの大きさ 2.7 倍', '細かい振動 5.0'])
        self.assertEqual(w['by'], '振動AI・揺れの大きさ・細かい振動')
        page = Path(__file__).with_name('diary_v3.html').read_text(encoding='utf-8')
        files = [page] + [(ROOT / f'host/web/diary_v3/{f}').read_text(encoding='utf-8') for f in ('main.js', 'text.js')]
        for text in files:
            for word in ('検出', '幼虫が動', '異常なし'):
                self.assertNotIn(word, text)

    def test_diary_v4_sequences_check_status_and_summary(self):
        """/diary-v4 (v4 brief 6-7, T04/T06/T09-T14): the consecutive observation is derived from the
        records only: an AI-visible stop with the arm staying, then re-takes from that view for
        LARVA_LAST_SEEN_HERE; motion between captures from the actuation log ('unknown' without it,
        'moved' when a move began between); a park ends the card and the next signal is the
        re-exploration; a signal without a capture is not a re-take; an episode that took every view
        is not an anchor unless it stopped on AI; the check status keeps unchecked, partial, all, no
        visible, no photos and 'could not read' apart."""
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        module = (ROOT / 'host/web/diary_v4/text.js').as_uri()
        script = ('import(process.argv[1]).then(m=>{'
                  'const V=s=>({class_name:"VISIBLE_LARVA",score:s}),N=s=>({class_name:"NO_VISIBLE_LARVA",score:s});'
                  'const T=s=>"2026-11-23T20:"+String(38+Math.floor(s/60)).padStart(2,"0")+":"+String(s%60).padStart(2,"0")+"+00:00";'
                  'const ph=(id,pose,a,r)=>({kind:"PHOTO",pose,action_id:id,reasons:r||[],photo:{action_id:id,pose,ai:a}});'
                  'const A=(kind,s,id,pose)=>({kind,time_pc:T(s),action_id:id,pose});'
                  'const mk=(arm)=>{const e={arm};const S=(seq,t,steps)=>({run:"r",seq,t,entry:e,forwarded:true,steps});'
                  'return [S(3,1,[ph("t3","TOP",N(94)),ph("b3","BACK",V(98))]),S(4,2,[ph("b4","BACK",V(99),["LARVA_LAST_SEEN_HERE"])]),'
                  'S(45,3,[{kind:"WAIT",reasons:["SELF_ACTUATION_RECENT"]}]),'
                  'S(5,4,[ph("b5","BACK",V(98),["LARVA_LAST_SEEN_HERE"])]),S(6,5,[ph("b6","BACK",V(98),["LARVA_LAST_SEEN_HERE"])]),'
                  'S(7,6,[ph("f7","FRONT",N(90)),ph("t7","TOP",N(90)),ph("k7","BACK",N(90)),{kind:"END",reasons:["EPISODE_BUDGET_EXHAUSTED"]}])]};'
                  'const full=[A("MOVE_BEGIN",1,"t3","TOP"),A("CAPTURE_BEGIN",2,"t3","TOP"),A("MOVE_BEGIN",3,"b3","BACK"),A("CAPTURE_BEGIN",4,"b3","BACK"),'
                  'A("CAPTURE_BEGIN",30,"b4","BACK"),A("CAPTURE_BEGIN",40,"b5","BACK"),A("CAPTURE_BEGIN",60,"b6","BACK"),A("PARK_BEGIN",62,undefined,"FRONT"),'
                  'A("CAPTURE_BEGIN",80,"f7","FRONT"),A("MOVE_BEGIN",85,"t7","TOP"),A("CAPTURE_BEGIN",87,"t7","TOP"),A("MOVE_BEGIN",90,"k7","BACK"),A("CAPTURE_BEGIN",92,"k7","BACK"),A("PARK_BEGIN",95,undefined,"FRONT")];'
                  # a move between b4 and b5 (both at BACK): the re-take is "moved", never "none"
                  'const moved=full.slice(0,5).concat([A("MOVE_BEGIN",35,"x","FRONT"),A("MOVE_BEGIN",37,"y","BACK")],full.slice(5));'
                  'const show=q=>[q.direction,q.anchorSeq,q.observations.map(o=>o.seq+":"+(o.motion||"-")).join(" "),q.retakes,q.end,q.next?q.next.seq:null,q.skipped.map(x=>x.seq)];'
                  'const sig=mk(full);const qs=m.observationSequences(sig);'
                  'const qm=m.observationSequences(mk(moved)),qn=m.observationSequences(mk([])),qu=m.observationSequences(mk(full.slice(0,5)));'
                  'const sum=[m.actionSummary(sig[0],qs[0],sig[1]),m.actionSummary(sig[1],qs[0],sig[2]),m.actionSummary(sig[5],null,null)];'
                  'const P=(id,l)=>({action_id:id});const ph5=["a","b","c","d","e"].map(P);'
                  'const st=[m.checkStatus(ph5,{},null),m.checkStatus(ph5,{a:{label:"larva_visible"},b:{label:"background"}},null),'
                  'm.checkStatus(ph5,{a:{label:"background"},b:{label:"background"}},null),'
                  'm.checkStatus(ph5,Object.fromEntries(["a","b","c","d","e"].map(k=>[k,{label:"background"}])),null),'
                  'm.checkStatus([],{},null),m.checkStatus(ph5,{a:{label:"larva_visible"}},"timeout")].map(x=>[x.state,x.text,x.sub]);'
                  'const hrs=[m.recordedHours([],0),m.recordedHours([[3600e3*2.5,3600e3*5.2]],0)];'
                  'console.log(JSON.stringify({qs:qs.map(show),qm:qm.map(show),qn:qn.map(show),qu:qu.map(show),sum,st,hrs}))})')
        result = subprocess.run([node, '-e', script, module], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr[:800])
        out = json.loads(result.stdout)
        # #3 stops on AI at BACK and stays; #4-#6 re-take BACK with no move; the WAIT signal is kept apart; park after #6; #7 re-explores
        self.assertEqual(out['qs'], [['BACK', 3, '3:- 4:none 5:none 6:none', 3, 'PARK', 7, [45]]])
        self.assertEqual(out['qm'][0][2], '3:- 4:none 5:moved 6:none')  # a move between captures is never "none"
        self.assertEqual(out['qn'], [])  # no arm log: the wait is not known, so no card
        self.assertEqual(out['qu'][0][2:5], ['3:- 4:none 5:unknown', 2, 'UNKNOWN'])  # the log stops: unknown, the card ends
        self.assertEqual(out['sum'], ['2方向を撮影し、後ろで待機。続く3回の合図で同じ方向を再撮影しました。',
                                      '後ろで待機し、同じ方向から再撮影しました（1回目）。', '3方向を撮影し、カメラは前へ戻りました。'])
        self.assertEqual(out['st'], [['UNCHECKED', '未確認', '5枚とも未確認'], ['PARTIAL', '2/5枚 確認済み', 'うち可視 1枚'],
                                     ['NONE_VISIBLE', '確認済み 2枚・可視 0枚', '5枚中'], ['ALL', '5/5枚 確認済み', '可視 0枚'],
                                     ['NO_PHOTOS', '写真なし', None], ['ERROR', '確認状況を取得できません', None]])
        self.assertEqual(out['hrs'], [[0, 24], [2, 6]])

    def test_diary_v4_reads_the_days_like_v3(self):
        """/diary-v4 keeps the v3 reading (T01-T03, T18, T21): the same days, counts, time line and
        highlight groups for the same entries; the v4 functions only add to it."""
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        script = ('Promise.all([import(process.argv[1]),import(process.argv[2])]).then(ms=>{const out=ms.map(m=>{'
                  'const ph=(id,t,seq,ai)=>({action_id:id,url:"/"+id,pose:"TOP",candidate_seq:seq,time_pc:t,ai});'
                  'const e={run:"r1",started_at_pc:"2026-11-23T14:50:00+00:00",duration_s:1200,candidates:2,candidate_offsets_s:[60,900],'
                  'signals:[{seq:1,t_s:60,by:["B2"]},{seq:2,t_s:900,by:["FOREST"]}],'
                  'photos:[ph("a","2026-11-23T14:51:05+00:00",1,{class_name:"VISIBLE_LARVA",score:95}),ph("b","2026-11-23T15:00:30+00:00",2,null),ph("a","2026-11-23T14:51:05+00:00",1,null)]};'
                  'const days=m.buildDays([e]);const r={};for(const [k,d] of days){const tl=m.dayTimeline(d);'
                  'r[k]=[d.signals.length,d.photos.map(p=>p.action_id),d.measuredMs,m.hourly(d).map(b=>b.signals).join(""),tl.signals.length,JSON.stringify(m.photoCounts(d.photos,{}))]}'
                  'return r});console.log(JSON.stringify(out))})')
        mods = [(ROOT / f'host/web/{d}/text.js').as_uri() for d in ('diary_v3', 'diary_v4', 'diary_v5', 'diary_v6', 'diary_v7')]
        script = script.replace('Promise.all([import(process.argv[1]),import(process.argv[2])])', 'Promise.all([1,2,3,4,5].map(i=>import(process.argv[i])))')
        result = subprocess.run([node, '-e', script, *mods], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr[:600])
        v3, v4, v5, v6, v7 = json.loads(result.stdout)
        self.assertEqual(v3, v4)
        self.assertEqual(v4, v5)  # v5 too (V501/V508)
        self.assertEqual(v5, v6)  # v6 adds the hour overview only
        self.assertEqual(v6, v7)  # v7: the same days and counts (only the end wording changes)
        self.assertEqual(sorted(v4), ['2026-11-23', '2026-11-24'])

    def test_diary_v5_photo_summary_and_sequence_stats(self):
        """/diary-v5 (v5 brief 4.2, 6; V502/V503/V507/V511/V513/V514): the AI "写っている" count is the
        winning class over the day's unique photos (any score; >= 80 counted apart), a missing or invalid
        AI output is unknown (never not-visible) and the three add up to the total; human counts are null
        when the labels could not be read; a card's stats: photos vs re-takes, the time between the first
        and the last photo, and the camera position held / moved / unknown from the gaps."""
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        module = (ROOT / 'host/web/diary_v5/text.js').as_uri()
        script = ('import(process.argv[1]).then(m=>{'
                  'const V=s=>({class_name:"VISIBLE_LARVA",score:s}),N=s=>({class_name:"NO_VISIBLE_LARVA",score:s});'
                  'const P=(id,ai)=>({action_id:id,ai});'
                  'const ph=[P("a",V(98)),P("b",V(60)),P("c",N(99)),P("d",null),P("e",V(140)),P("f",V(0))];'
                  'const labels={c:{label:"larva_visible"},a:{label:"background"}};'
                  'const s=m.dailyPhotoSummary(ph,labels,null,16),x=m.dailyPhotoSummary(ph,labels,"timeout",2),z=m.dailyPhotoSummary([],{},null,0);'
                  'const O=(seq,ms,motion)=>({seq,motion,photo:{ms,timeKnown:true}});'
                  'const q=g=>({observations:[O(3,0,null),O(4,31e3,g[0]),O(5,41e3,g[1]),O(6,64239,g[2])]});'
                  'const st=[q(["none","none","none"]),q(["none","moved","none"]),q(["none","unknown","none"]),q(["unknown","moved","none"])].map(m.sequenceStats);'
                  'const nt={observations:[{seq:1,photo:{ms:0,timeKnown:false}},{seq:2,motion:"none",photo:{ms:5,timeKnown:true}}]};'
                  'console.log(JSON.stringify({s,x,z,st:st.map(t=>[t.photos,t.retakes,t.elapsedMs,t.hold]),nt:m.sequenceStats(nt).elapsedMs}))})')
        result = subprocess.run([node, '-e', script, module], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr[:800])
        out = json.loads(result.stdout)
        s = out['s']
        self.assertEqual([s['totalPhotos'], s['aiVisible'], s['aiVisible80'], s['aiNonVisible'], s['aiUnknown']], [6, 3, 1, 1, 2])  # 98, 60, 0 visible; 140 out of range: unknown
        self.assertEqual(s['aiVisible'] + s['aiNonVisible'] + s['aiUnknown'], s['totalPhotos'])
        self.assertEqual([s['humanVisible'], s['humanReviewed'], s['humanStatus'], s['sequenceCount']], [1, 2, 'available', 16])  # AI not visible + human visible stays human visible
        self.assertEqual([out['x']['humanVisible'], out['x']['humanReviewed'], out['x']['humanStatus']], [None, None, 'unavailable'])  # not 0
        self.assertEqual([out['z']['totalPhotos'], out['z']['aiVisible']], [0, 0])
        self.assertEqual(out['st'], [[4, 3, 64239, 'held'], [4, 3, 64239, 'moved'], [4, 3, 64239, 'unknown'], [4, 3, 64239, 'moved']])
        self.assertIsNone(out['nt'])  # a photo without its capture time: no interval

    def test_diary_v7_end_wording_composition_and_sequence_anchor(self):
        """/diary-v7 (v7 brief 9, T02/T04/T15/T16): the end of an episode follows the firmware order — the
        capture budget is checked before the AI stop, and the AI stop leaves no reason record — so "AI判定で撮影
        終了" only when the last photo is a visible candidate (>= 80) before the budget; three views taken is
        "3方向を撮影して終了" even when the third photo is visible; a visible photo below 80 does not stop. The
        photo composition counts the winning class (any score), the other photos (not visible + no AI output),
        and has no percentage without photos. A consecutive observation is still anchored on the last photo
        being a visible candidate with the arm staying (a three-view episode can anchor one)."""
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        module = (ROOT / 'host/web/diary_v7/text.js').as_uri()
        script = ('import(process.argv[1]).then(m=>{'
                  'const V=s=>({class_name:"VISIBLE_LARVA",score:s}),N=s=>({class_name:"NO_VISIBLE_LARVA",score:s});'
                  'const ph=(id,pose,a,r)=>({kind:"PHOTO",pose,action_id:id,reasons:r||[],photo:{action_id:id,pose,ai:a,ms:0}});'
                  'const S=(seq,steps)=>({run:"r",seq,t:seq,entry:{arm:[]},forwarded:true,steps});'
                  'const ends=[S(1,[ph("a","TOP",N(90)),ph("b","BACK",V(98))]),'                       # stopped on the AI
                  'S(2,[ph("c","BACK",N(96)),ph("d","FRONT",N(91)),ph("e","TOP",V(99))]),'             # third view visible: budget
                  'S(3,[ph("f","BACK",N(96)),ph("g","FRONT",V(75)),ph("h","TOP",N(79))]),'             # 02:51 case: 75 does not stop
                  'S(4,[ph("i","BACK",N(96)),ph("j","FRONT",V(75))]),'                                 # below 80, budget left: not an AI stop
                  'S(5,[ph("k","TOP",V(99)),{kind:"END",reasons:["EPISODE_BUDGET_EXHAUSTED"]}])'          # the log says budget
                  '].map(x=>m.episodeSteps(x,x.entry,null).end);'
                  'const T=s=>"2026-11-23T20:38:"+String(s).padStart(2,"0")+"+00:00",A=(kind,s,id,pose)=>({kind,time_pc:T(s),action_id:id,pose});'
                  'const e={arm:[A("CAPTURE_BEGIN",1,"c","BACK"),A("MOVE_BEGIN",2,"d","FRONT"),A("CAPTURE_BEGIN",3,"d","FRONT"),A("MOVE_BEGIN",4,"e","TOP"),A("CAPTURE_BEGIN",5,"e","TOP"),A("CAPTURE_BEGIN",30,"x","TOP")]};'
                  'const sq=[{run:"r",seq:1,t:1,entry:e,forwarded:true,steps:[ph("c","BACK",N(96)),ph("d","FRONT",N(91)),ph("e","TOP",V(99))]},'
                  '{run:"r",seq:2,t:2,entry:e,forwarded:true,steps:[ph("x","TOP",V(97),["LARVA_LAST_SEEN_HERE"])]}];'
                  'const q=m.observationSequences(sq);'
                  'const P=a=>({ai:a});'
                  'const comp=[m.photoComposition([P(V(98)),P(V(60)),P(N(99)),P(null)]),m.photoComposition([])];'
                  'const tip=m.sequenceTip({direction:"FRONT"},{photos:4,retakes:3,hold:"held",elapsedMs:62259});'
                  'console.log(JSON.stringify({ends:ends.map(x=>[x.code,x.text]),q:q.map(x=>[x.direction,x.anchorSeq,x.retakes]),comp,tip}))})')
        result = subprocess.run([node, '-e', script, module], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stderr[:800])
        out = json.loads(result.stdout)
        self.assertEqual(out['ends'], [['AI_VISIBLE', 'AI判定で撮影終了'], ['BUDGET', '3方向を撮影して終了'], ['BUDGET', '3方向を撮影して終了'],
                                       ['ENDED', '終了'], ['BUDGET', '撮影の上限で終了']])
        self.assertEqual(out['q'], [['TOP', 1, 1]])  # a three-view episode ending on a visible photo with the arm staying anchors
        self.assertEqual(out['comp'], [dict(total=4, visible=2, other=2, unknown=1, pct=50), dict(total=0, visible=0, other=0, unknown=0, pct=None)])
        self.assertEqual(out['tip'], '前から4枚、同じ方向で移動せずに再撮影3回（1分2秒）')

    def test_page_modules_parse_and_every_import_is_exported(self):
        """ES modules under host/web (all pages): syntax, each named import exists in its module
        (a missing export stops the whole page with nothing but a console error), and no
        module assigns a name it imports (imported bindings are read-only)."""
        import re
        import subprocess
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not installed')
        static = ROOT / 'host' / 'web'
        files = sorted(static.rglob('*.js'))
        self.assertTrue(files)
        for file in files:
            result = subprocess.run([node, '--check', str(file)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, f'{file.name}: {result.stderr[:400]}')
        # Modules other than main.js load in Node (no DOM work at load time); list their exports.
        # The classic page scripts they read at load time are provided as on the page.
        loader = ('const fs=require("fs"),url=require("url");'
                  f'globalThis.BllObservationView=require({json.dumps(str(Path(__file__).with_name("observation_view.js")))});'
                  '(async()=>{const out={};'
                  'for(const f of JSON.parse(process.argv[1])){out[f]=Object.keys(await import(url.pathToFileURL(f)))}'
                  'console.log(JSON.stringify(out))})().catch(e=>{console.error(e.stack);process.exit(1)})')
        loadable = [str(f) for f in files if f.name != 'main.js']
        result = subprocess.run([node, '-e', loader, json.dumps(loadable)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr[:600])
        exports = {Path(k).resolve(): set(v) for k, v in json.loads(result.stdout).items()}
        for file in files:
            text = file.read_text(encoding='utf-8')
            for names, target in re.findall(r"^import \{([^}]*)\} from '([^']+)';", text, re.M):
                path = (file.parent / target).resolve()
                self.assertIn(path, exports, f'{file.name}: {target} not found')
                for name in [n.strip().split(' as ')[0] for n in names.split(',')]:
                    self.assertIn(name, exports[path], f'{file.name} imports {name} from {target}')
                    assign = re.search(r'(?<!const )(?<!let )(?<!var )(?<![\w$.])' + re.escape(name)
                                       + r'\s*(=(?![=>])|\+\+|--|[-+*/%|&^]=)|(\+\+|--)' + re.escape(name) + r'(?![\w$])', text)
                    self.assertIsNone(assign, f'{file.parent.name}/{file.name} assigns imported {name}')
        pages = {Path(__file__).with_name('review.html'): ('review/main', '__TOKEN__'),
                 Path(__file__).with_name('index.html'): ('live/main', '__TOKEN__'),
                 Path(__file__).with_name('episodes.html'): ('episodes/main', None),
                 Path(__file__).with_name('demo.html'): ('demo/main', None),
                 Path(__file__).with_name('demo_prev.html'): ('demo_prev/main', None),  # comparison snapshot
                 Path(__file__).with_name('diary.html'): ('diary/main', None),
                 Path(__file__).with_name('diary_v2.html'): ('diary_v2/main', None),  # v1 kept for comparison
                 Path(__file__).with_name('diary_v3.html'): ('diary_v3/main', None),  # v2 kept for comparison
                 Path(__file__).with_name('diary_v4.html'): ('diary_v4/main', None),  # v3 kept for comparison
                 Path(__file__).with_name('diary_v5.html'): ('diary_v5/main', None),  # v4 kept for comparison
                 Path(__file__).with_name('diary_v6.html'): ('diary_v6/main', None),  # v5 kept for comparison
                 Path(__file__).with_name('diary_v7.html'): ('diary_v7/main', None),  # v6 kept for comparison
                 ROOT / 'host' / 'vision_capture' / 'index.html': ('notes/main', '__BLL_TOKEN__')}
        for file, (main, token) in pages.items():
            page = file.read_text(encoding='utf-8')
            self.assertIn(f'<script type="module" src="/static/{main}.js"></script>', page, file.name)
            self.assertTrue((static / (main + '.js')).is_file(), main)
            self.assertNotIn('<script>', page, f'{file.name}: inline script left')
            if token:
                self.assertIn(f'<meta name="bll-token" content="{token}">', page, file.name)


if __name__ == '__main__':
    unittest.main()
