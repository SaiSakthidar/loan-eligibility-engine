"""Guards for CloudFormation properties that cfn-lint and unit tests cannot catch."""
from pathlib import Path

import yaml

RESOURCES = Path(__file__).resolve().parents[2] / "resources"


class _CfnLoader(yaml.SafeLoader):
    pass


_CfnLoader.add_multi_constructor("!", lambda loader, suffix, node: None)  # ignore !Ref/!Sub/...


def resource(file: str, name: str) -> dict:
    return yaml.load((RESOURCES / file).read_text(), Loader=_CfnLoader)["Resources"][name]


def test_alarm_topic_is_not_encrypted_with_the_aws_managed_sns_key():
    # CloudWatch alarms cannot publish to topics encrypted with alias/aws/sns (key policy is fixed).
    assert resource("alarms.yml", "AlertsTopic").get("Properties", {}).get("KmsMasterKeyId") != "alias/aws/sns"


def test_n8n_ami_is_pinned_so_deploys_never_replace_the_instance():
    # An unversioned {{resolve:ssm:...ami-amazon-linux-latest...}} re-resolves on every update.
    image = resource("ec2-n8n.yml", "N8nInstance")["Properties"]["ImageId"]
    assert image.startswith("ami-")


def test_rds_pinned_minor_version_is_not_combined_with_auto_minor_upgrades():
    props = resource("rds.yml", "Database")["Properties"]
    assert not (props.get("AutoMinorVersionUpgrade") and props["EngineVersion"].count(".") >= 1)
