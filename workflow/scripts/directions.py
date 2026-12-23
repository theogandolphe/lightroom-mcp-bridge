"""Choose two contrasting treatments from a reviewed color edit."""
from copy import deepcopy
from creative import measure,strategy


def directions(m,genre):
    lo,mid,hi=m['tone']
    span=hi-lo
    portrait=genre=='Portrait'
    group=genre in ('Group','Documentary','People')
    graphic=genre=='Graphic'
    scenic=genre in ('Landscape','Place')
    silhouette=genre=='Silhouette'
    scores={
        'Natural editorial':2+6*group+2*(m['black']>3)+2*(m['white']>1),
        'Cinematic warmth':2+5*portrait+5*silhouette+2*(min(m['warm'],m['cool'])>6),
        'Dramatic contrast':2+4*scenic+2*(genre=='Action')+int(span<70)-3*(m['black']>2),
        'Monochrome':2+3*(span>60)+portrait+graphic-3*group,
        'Fine art':1+5*graphic+3*(max(m['warm'],m['cool'])>55 and not group)+2*silhouette+2*scenic}
    return sorted(scores,key=scores.get,reverse=True)[:2]


def evaluate(im,detector,genre,note):
    m=measure(im,detector.detect(im))
    if m['colorful']<2:raise ValueError('Choose a color edit')
    role=genre or strategy(m)['role']
    if role=='Portrait' and m['faces']!=1:raise ValueError('Confirm portrait face')
    return dict(genre=role,metric=m,version=2,marks={f'Detail {i}':point for i,point in enumerate(note['regions'],1)},
                looks=directions(m,role))


def develop_look(frame,ev,branch):
    f=deepcopy(frame)
    edit=f['edit']
    s=edit['set']
    name=ev['looks'][('light','contrast').index(branch)]
    def shift(**values):
        for k,v in values.items():s[k]=max(-100,min(100,s.get(k,0)+v))
    def sky():
        edit.setdefault('masks',[]).append(dict(kind='linear',name='Upper falloff',
            **{'from':dict(x=.5,y=.01),'to':dict(x=.5,y=.53)},set=dict(exposure=-.44,highlights=-15)))
    if name=='Cinematic warmth':
        if 'Temperature' in s:s['Temperature']=min(9000,s['Temperature']+380)
        shift(Shadows2012=12,Blacks2012=6,Highlights2012=-8,HueAdjustmentBlue=-16,
              SaturationAdjustmentOrange=-6,SaturationAdjustmentGreen=-22)
        s.update(SplitToningShadowHue=197,SplitToningShadowSaturation=10,
                 SplitToningHighlightHue=34,SplitToningHighlightSaturation=13)
        goal='Carry amber light into the highlights and cool the shade. Preserve texture in the darks.'
    elif name=='Monochrome':
        for k in list(s):
            if k.startswith('SplitToning'):del s[k]
        s.update(Saturation=-100,Contrast2012=32,LuminanceAdjustmentOrange=14,
                 LuminanceAdjustmentYellow=34,LuminanceAdjustmentBlue=-34,
                 ToneCurvePV2012=[0,5,55,42,130,138,210,224,255,251])
        shift(Shadows2012=16,Blacks2012=6)
        goal='Use light and dark shapes to separate the gesture from the background.'
    elif name=='Dramatic contrast':
        shift(Contrast2012=14,Blacks2012=-9,Dehaze=7,Highlights2012=-12,
              LuminanceAdjustmentBlue=-24,SaturationAdjustmentBlue=-12,Texture=5)
        if ev['genre'] in ('Landscape','Place'):sky()
        goal='Deepen the blue field and keep texture in bright edges.'
    elif name=='Fine art' and ev['genre']=='Graphic':
        s.update(SaturationAdjustmentOrange=-79,SaturationAdjustmentYellow=32,
                 SaturationAdjustmentGreen=-68,SaturationAdjustmentBlue=-45,
                 LuminanceAdjustmentOrange=-21,LuminanceAdjustmentYellow=31,
                 SplitToningShadowHue=195,SplitToningShadowSaturation=12,
                 SplitToningHighlightSaturation=0,PostCropVignetteAmount=-15)
        shift(Contrast2012=12,Shadows2012=9,Texture=6)
        goal='Isolate yellow against muted earth and cool shadows. Check skin and fabric edges.'
        # A missed figure can share the same orange range as the landscape.
        if ev.get('version',1)>=2:
            s.update(SaturationAdjustmentOrange=-32,LuminanceAdjustmentOrange=-9,
                     SaturationAdjustmentYellow=19,LuminanceAdjustmentYellow=25,
                     SaturationAdjustmentBlue=-22,SplitToningShadowSaturation=7)
    elif name=='Fine art':
        s.update(Saturation=-84,Contrast2012=27,SplitToningShadowHue=216,
                 SplitToningShadowSaturation=18,SplitToningHighlightHue=42,
                 SplitToningHighlightSaturation=14,LuminanceAdjustmentBlue=-37)
        shift(Shadows2012=8,Highlights2012=-12)
        if ev['genre'] in ('Landscape','Place'):sky()
        goal='Separate silver highlights from ink-blue shadows while retaining a trace of color.'
    else:
        shift(Shadows2012=10,Contrast2012=-7,Blacks2012=5,Highlights2012=-9)
        goal='Open shadows and soften contrast while retaining the light of the scene.'
    f['intent']=name+'. '+goal
    return f
