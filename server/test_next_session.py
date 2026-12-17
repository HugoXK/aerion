import unittest
from next_session import binding_matches

class NextSessionTest(unittest.TestCase):
    def setUp(self):
        self.p={'workspace':{'id':'ws_a'},'session':{'id':'ses_a'}}
        self.h={'X-Aerion-Workspace':'ws_a','X-Aerion-Session':'ses_a'}
    def test_legacy_unchanged(self):
        self.assertTrue(binding_matches({},self.p))
        self.assertTrue(binding_matches({},None))
    def test_exact_binding(self):
        self.assertTrue(binding_matches(self.h,self.p))
    def test_wrong_workspace_equal_revision(self):
        self.assertFalse(binding_matches(self.h,{**self.p,'workspace':{'id':'ws_b'}}))
    def test_wrong_session_same_workspace(self):
        self.assertFalse(binding_matches(self.h,{**self.p,'session':{'id':'ses_b'}}))
    def test_partial_binding(self):
        self.assertFalse(binding_matches({'X-Aerion-Workspace':'ws_a'},self.p))
    def test_wrong_mode(self):
        self.assertFalse(binding_matches(self.h,None))
